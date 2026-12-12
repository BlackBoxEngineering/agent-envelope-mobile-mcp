import { execFile } from 'node:child_process';
import { freemem, loadavg, totalmem } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const NVIDIA_QUERY_FIELDS = [
  'index',
  'name',
  'utilization.gpu',
  'memory.used',
  'memory.total',
  'power.draw',
];

function finiteNumber(value, { minimum = 0, maximum = Number.MAX_VALUE, nullable = false } = {}) {
  if (nullable && (value === '' || value === '[N/A]' || value === 'N/A')) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) return null;
  return parsed;
}

function rounded(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function updateMaximum(current, value) {
  return Number.isFinite(value) ? (current === null ? value : Math.max(current, value)) : current;
}

function updateMinimum(current, value) {
  return Number.isFinite(value) ? (current === null ? value : Math.min(current, value)) : current;
}

class ResourceSummaryAccumulator {
  constructor() {
    this.capturedSampleCount = 0;
    this.host = {
      totalMemoryBytes: null,
      minimumFreeMemoryBytes: null,
      maximumUsedMemoryRatio: null,
      maximumLoadAverage1m: null,
    };
    this.process = { peakRssBytes: null };
    this.accelerators = new Map();
  }

  add(sample) {
    this.capturedSampleCount += 1;
    this.host.totalMemoryBytes = updateMaximum(this.host.totalMemoryBytes, sample.host?.totalMemoryBytes);
    this.host.minimumFreeMemoryBytes = updateMinimum(this.host.minimumFreeMemoryBytes, sample.host?.freeMemoryBytes);
    this.host.maximumUsedMemoryRatio = updateMaximum(this.host.maximumUsedMemoryRatio, sample.host?.usedMemoryRatio);
    this.host.maximumLoadAverage1m = updateMaximum(this.host.maximumLoadAverage1m, sample.host?.loadAverage1m);
    this.process.peakRssBytes = updateMaximum(this.process.peakRssBytes, sample.process?.rssBytes);
    for (const device of sample.accelerator?.devices ?? []) {
      const current = this.accelerators.get(device.index) ?? {
        index: device.index,
        name: device.name,
        sampleCount: 0,
        utilizationTotal: 0,
        maximumUtilizationPercent: null,
        peakMemoryUsedMiB: null,
        memoryTotalMiB: null,
        peakPowerDrawWatts: null,
      };
      current.sampleCount += 1;
      current.utilizationTotal += device.utilizationPercent;
      current.maximumUtilizationPercent = updateMaximum(current.maximumUtilizationPercent, device.utilizationPercent);
      current.peakMemoryUsedMiB = updateMaximum(current.peakMemoryUsedMiB, device.memoryUsedMiB);
      current.memoryTotalMiB = updateMaximum(current.memoryTotalMiB, device.memoryTotalMiB);
      current.peakPowerDrawWatts = updateMaximum(current.peakPowerDrawWatts, device.powerDrawWatts);
      this.accelerators.set(device.index, current);
    }
  }

  report({ retainedSampleCount, failedSampleCount }) {
    return {
      capturedSampleCount: this.capturedSampleCount,
      retainedSampleCount,
      failedSampleCount,
      host: { ...this.host },
      process: { ...this.process },
      accelerators: [...this.accelerators.values()].sort((left, right) => left.index - right.index).map((device) => ({
        index: device.index,
        name: device.name,
        sampleCount: device.sampleCount,
        averageUtilizationPercent: rounded(device.utilizationTotal / device.sampleCount, 2),
        maximumUtilizationPercent: device.maximumUtilizationPercent,
        peakMemoryUsedMiB: device.peakMemoryUsedMiB,
        memoryTotalMiB: device.memoryTotalMiB,
        peakPowerDrawWatts: device.peakPowerDrawWatts,
      })),
    };
  }
}

export function parseNvidiaSmiCsv(output) {
  if (typeof output !== 'string') throw new Error('nvidia-smi output must be a string');
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 32) throw new Error('nvidia-smi returned too many devices');
  return lines.map((line) => {
    const fields = line.split(',').map((field) => field.trim());
    if (fields.length !== NVIDIA_QUERY_FIELDS.length) throw new Error('nvidia-smi returned an unexpected field count');
    const [indexText, name, utilizationText, usedText, totalText, powerText] = fields;
    const index = finiteNumber(indexText, { maximum: 31 });
    const utilizationPercent = finiteNumber(utilizationText, { maximum: 100 });
    const memoryUsedMiB = finiteNumber(usedText);
    const memoryTotalMiB = finiteNumber(totalText);
    const powerDrawWatts = finiteNumber(powerText, { nullable: true });
    if (!Number.isInteger(index) || !name || name.length > 256 || utilizationPercent === null
      || memoryUsedMiB === null || memoryTotalMiB === null || memoryUsedMiB > memoryTotalMiB) {
      throw new Error('nvidia-smi returned invalid device data');
    }
    return { index, name, utilizationPercent, memoryUsedMiB, memoryTotalMiB, powerDrawWatts };
  });
}

export async function queryNvidiaResources({ command = 'nvidia-smi', execute = execFileAsync } = {}) {
  try {
    const { stdout } = await execute(command, [
      `--query-gpu=${NVIDIA_QUERY_FIELDS.join(',')}`,
      '--format=csv,noheader,nounits',
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    return { available: true, provider: 'nvidia', devices: parseNvidiaSmiCsv(stdout) };
  } catch (error) {
    const reason = error?.code === 'ENOENT'
      ? 'nvidia_smi_unavailable'
      : error?.killed || error?.code === 'ETIMEDOUT'
        ? 'nvidia_smi_timeout'
        : 'nvidia_smi_query_failed';
    return { available: false, provider: 'nvidia', reason, devices: [] };
  }
}

export async function sampleHostResources({
  clock = () => Date.now(),
  hostTotalMemory = totalmem,
  hostFreeMemory = freemem,
  hostLoadAverage = loadavg,
  processMemoryUsage = () => process.memoryUsage(),
  acceleratorQuery = queryNvidiaResources,
} = {}) {
  const totalMemoryBytes = hostTotalMemory();
  const freeMemoryBytes = hostFreeMemory();
  const loads = hostLoadAverage();
  const memory = processMemoryUsage();
  return {
    observedAt: new Date(clock()).toISOString(),
    host: {
      totalMemoryBytes,
      freeMemoryBytes,
      usedMemoryRatio: totalMemoryBytes > 0 ? rounded((totalMemoryBytes - freeMemoryBytes) / totalMemoryBytes) : null,
      loadAverage1m: finiteNumber(loads?.[0]),
      loadAverage5m: finiteNumber(loads?.[1]),
      loadAverage15m: finiteNumber(loads?.[2]),
    },
    process: { rssBytes: finiteNumber(memory?.rss) },
    accelerator: await acceleratorQuery(),
  };
}

export function summarizeResourceSamples(samples, { capturedSampleCount = samples.length, failedSampleCount = 0 } = {}) {
  const accumulator = new ResourceSummaryAccumulator();
  samples.forEach((sample) => accumulator.add(sample));
  const report = accumulator.report({ retainedSampleCount: samples.length, failedSampleCount });
  return { ...report, capturedSampleCount };
}

export class HostResourceMonitor {
  constructor({
    sampler = sampleHostResources,
    intervalMs = 5_000,
    maxRetainedSamples = 4_096,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = {}) {
    if (typeof sampler !== 'function') throw new Error('resource sampler is required');
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new Error('resource interval must be a positive safe integer');
    if (!Number.isSafeInteger(maxRetainedSamples) || maxRetainedSamples < 2) throw new Error('resource sample limit must be at least two');
    this.sampler = sampler;
    this.intervalMs = intervalMs;
    this.maxRetainedSamples = maxRetainedSamples;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.samples = [];
    this.capturedSampleCount = 0;
    this.failedSampleCount = 0;
    this.summary = new ResourceSummaryAccumulator();
    this.timer = null;
    this.inFlight = null;
    this.started = false;
  }

  async capture() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const sample = await this.sampler();
        this.capturedSampleCount += 1;
        this.summary.add(sample);
        if (this.samples.length < this.maxRetainedSamples) this.samples.push(sample);
        else this.samples[this.samples.length - 1] = sample;
      } catch {
        this.failedSampleCount += 1;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  async start() {
    if (this.started) throw new Error('resource monitor has already started');
    this.started = true;
    await this.capture();
    this.timer = this.setIntervalFn(() => void this.capture(), this.intervalMs);
    this.timer?.unref?.();
  }

  async stop() {
    if (!this.started) throw new Error('resource monitor has not started');
    if (this.timer !== null) this.clearIntervalFn(this.timer);
    this.timer = null;
    if (this.inFlight) await this.inFlight;
    await this.capture();
    const samples = [...this.samples];
    return {
      type: 'agentenvelope.mobileResourceTelemetry',
      version: 1,
      intervalMs: this.intervalMs,
      truncated: this.capturedSampleCount > this.maxRetainedSamples,
      summary: this.summary.report({
        retainedSampleCount: samples.length,
        failedSampleCount: this.failedSampleCount,
      }),
      samples,
    };
  }
}
