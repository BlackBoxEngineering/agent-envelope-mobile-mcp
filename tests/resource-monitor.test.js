import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HostResourceMonitor,
  parseNvidiaSmiCsv,
  queryNvidiaResources,
  sampleHostResources,
  summarizeResourceSamples,
} from '../src/persona/resource-monitor.js';

function sample(sequence, { gpu = true } = {}) {
  return {
    observedAt: `2026-09-27T10:00:0${sequence}.000Z`,
    host: {
      totalMemoryBytes: 1_000,
      freeMemoryBytes: 600 - sequence * 100,
      usedMemoryRatio: Number((0.4 + sequence * 0.1).toFixed(4)),
      loadAverage1m: sequence,
      loadAverage5m: sequence / 2,
      loadAverage15m: sequence / 4,
    },
    process: { rssBytes: 100 + sequence * 10 },
    accelerator: gpu ? {
      available: true,
      provider: 'nvidia',
      devices: [{
        index: 0,
        name: 'Test GPU',
        utilizationPercent: sequence * 10,
        memoryUsedMiB: sequence * 100,
        memoryTotalMiB: 8_192,
        powerDrawWatts: 40 + sequence,
      }],
    } : { available: false, provider: 'nvidia', reason: 'nvidia_smi_unavailable', devices: [] },
  };
}

test('NVIDIA CSV parser retains bounded numeric device measurements', () => {
  const devices = parseNvidiaSmiCsv([
    '0, NVIDIA GeForce GTX 1080 Ti, 74, 5000, 11264, 188.42',
    '1, NVIDIA GeForce GTX 1080 Ti, 0, 120, 11264, [N/A]',
  ].join('\r\n'));

  assert.deepEqual(devices, [
    {
      index: 0,
      name: 'NVIDIA GeForce GTX 1080 Ti',
      utilizationPercent: 74,
      memoryUsedMiB: 5_000,
      memoryTotalMiB: 11_264,
      powerDrawWatts: 188.42,
    },
    {
      index: 1,
      name: 'NVIDIA GeForce GTX 1080 Ti',
      utilizationPercent: 0,
      memoryUsedMiB: 120,
      memoryTotalMiB: 11_264,
      powerDrawWatts: null,
    },
  ]);
  assert.throws(() => parseNvidiaSmiCsv('0, Bad GPU, 101, 1, 10, 20'), /invalid device data/);
});

test('NVIDIA query reports a bounded reason without exposing command output', async () => {
  const unavailable = await queryNvidiaResources({
    execute: async () => {
      const error = new Error('sensitive command output');
      error.code = 'ENOENT';
      throw error;
    },
  });

  assert.deepEqual(unavailable, {
    available: false,
    provider: 'nvidia',
    reason: 'nvidia_smi_unavailable',
    devices: [],
  });
  assert.equal(JSON.stringify(unavailable).includes('sensitive'), false);
});

test('host sampling combines machine, process and optional accelerator evidence', async () => {
  const measured = await sampleHostResources({
    clock: () => Date.parse('2026-09-27T10:00:00.000Z'),
    hostTotalMemory: () => 1_000,
    hostFreeMemory: () => 250,
    hostLoadAverage: () => [1, 0.5, 0.25],
    processMemoryUsage: () => ({ rss: 125 }),
    acceleratorQuery: async () => ({ available: false, provider: 'nvidia', reason: 'nvidia_smi_unavailable', devices: [] }),
  });

  assert.deepEqual(measured.host, {
    totalMemoryBytes: 1_000,
    freeMemoryBytes: 250,
    usedMemoryRatio: 0.75,
    loadAverage1m: 1,
    loadAverage5m: 0.5,
    loadAverage15m: 0.25,
  });
  assert.deepEqual(measured.process, { rssBytes: 125 });
  assert.equal(measured.accelerator.available, false);
});

test('resource summaries expose host peaks and per-GPU utilization, memory and power', () => {
  const summary = summarizeResourceSamples([sample(1), sample(2), sample(3)]);

  assert.deepEqual(summary.host, {
    totalMemoryBytes: 1_000,
    minimumFreeMemoryBytes: 300,
    maximumUsedMemoryRatio: 0.7,
    maximumLoadAverage1m: 3,
  });
  assert.deepEqual(summary.process, { peakRssBytes: 130 });
  assert.deepEqual(summary.accelerators, [{
    index: 0,
    name: 'Test GPU',
    sampleCount: 3,
    averageUtilizationPercent: 20,
    maximumUtilizationPercent: 30,
    peakMemoryUsedMiB: 300,
    memoryTotalMiB: 8_192,
    peakPowerDrawWatts: 43,
  }]);
});

test('resource monitor retains a bounded series and marks truncated evidence', async () => {
  const sequences = [1, 2, 9, 8, 3];
  let intervalCallback;
  const timer = { unref() {} };
  const monitor = new HostResourceMonitor({
    sampler: async () => sample(sequences.shift()),
    intervalMs: 5_000,
    maxRetainedSamples: 3,
    setIntervalFn: (callback) => {
      intervalCallback = callback;
      return timer;
    },
    clearIntervalFn: (value) => assert.equal(value, timer),
  });

  await monitor.start();
  assert.equal(typeof intervalCallback, 'function');
  await monitor.capture();
  await monitor.capture();
  await monitor.capture();
  const report = await monitor.stop();

  assert.equal(report.type, 'agentenvelope.mobileResourceTelemetry');
  assert.equal(report.summary.capturedSampleCount, 5);
  assert.equal(report.summary.retainedSampleCount, 3);
  assert.equal(report.summary.accelerators[0].maximumUtilizationPercent, 90);
  assert.equal(report.truncated, true);
  assert.deepEqual(report.samples.map((entry) => entry.observedAt), [
    '2026-09-27T10:00:01.000Z',
    '2026-09-27T10:00:02.000Z',
    '2026-09-27T10:00:03.000Z',
  ]);
});
