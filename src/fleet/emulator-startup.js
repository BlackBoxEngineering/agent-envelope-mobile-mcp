import { availableParallelism, cpus, freemem, totalmem } from 'node:os';

import { validateEmulatorFleetConfig } from './emulator-fleet-config.js';

const BOOT_MODES = new Set(['existing', 'snapshot', 'cold']);
const GIBIBYTE = 1024 ** 3;

function cpuTicks(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('host CPU measurement is unavailable');
  return entries.reduce((summary, entry) => {
    const times = entry?.times;
    if (!times || Object.values(times).some((value) => !Number.isFinite(value) || value < 0)) {
      throw new Error('host CPU measurement is invalid');
    }
    const total = Object.values(times).reduce((sum, value) => sum + value, 0);
    return { idle: summary.idle + times.idle, total: summary.total + total };
  }, { idle: 0, total: 0 });
}

function boundedInteger(value, label, { minimum, maximum }) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

export async function measureFleetHostResources({
  cpuReader = cpus,
  freeMemoryReader = freemem,
  totalMemoryReader = totalmem,
  parallelismReader = availableParallelism,
  wait = (durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs)),
  sampleMs = 500,
} = {}) {
  boundedInteger(sampleMs, 'host capacity CPU sample milliseconds', { minimum: 100, maximum: 5_000 });
  const before = cpuTicks(cpuReader());
  await wait(sampleMs);
  const after = cpuTicks(cpuReader());
  const totalDelta = after.total - before.total;
  const idleDelta = after.idle - before.idle;
  if (totalDelta <= 0 || idleDelta < 0 || idleDelta > totalDelta) throw new Error('host CPU sample is invalid');
  const totalMemoryBytes = totalMemoryReader();
  const freeMemoryBytes = freeMemoryReader();
  const logicalProcessorCount = parallelismReader();
  if (!Number.isSafeInteger(totalMemoryBytes) || totalMemoryBytes <= 0
    || !Number.isSafeInteger(freeMemoryBytes) || freeMemoryBytes < 0 || freeMemoryBytes > totalMemoryBytes
    || !Number.isSafeInteger(logicalProcessorCount) || logicalProcessorCount < 1) {
    throw new Error('host capacity measurement is invalid');
  }
  return {
    logicalProcessorCount,
    totalMemoryBytes,
    freeMemoryBytes,
    cpuUtilizationPercent: Math.round((1 - idleDelta / totalDelta) * 1_000) / 10,
    sampleMs,
  };
}

export function createFleetHostCapacityReport({
  runId,
  requestedEmulators,
  measurement,
  maximumResidentEmulators = 5,
  minimumFreeMemoryBytes = 16 * GIBIBYTE,
  maximumCpuUtilizationPercent = 80,
  completedAt = new Date().toISOString(),
}) {
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(runId)) throw new Error('fleet capacity run id is invalid');
  boundedInteger(requestedEmulators, 'requested emulator count', { minimum: 1, maximum: 20 });
  boundedInteger(maximumResidentEmulators, 'maximum resident emulator count', { minimum: 1, maximum: 20 });
  boundedInteger(minimumFreeMemoryBytes, 'minimum free memory bytes', { minimum: 0, maximum: 1024 * GIBIBYTE });
  if (!Number.isFinite(maximumCpuUtilizationPercent) || maximumCpuUtilizationPercent < 1 || maximumCpuUtilizationPercent > 100) {
    throw new Error('maximum CPU utilization percent must be between one and one hundred');
  }
  if (typeof completedAt !== 'string' || !Number.isFinite(Date.parse(completedAt))) {
    throw new Error('fleet capacity completion time is invalid');
  }
  const host = {
    logicalProcessorCount: measurement?.logicalProcessorCount,
    totalMemoryBytes: measurement?.totalMemoryBytes,
    freeMemoryBytes: measurement?.freeMemoryBytes,
    cpuUtilizationPercent: measurement?.cpuUtilizationPercent,
    sampleMs: measurement?.sampleMs,
  };
  if (!Number.isSafeInteger(host.logicalProcessorCount) || host.logicalProcessorCount < 1
    || !Number.isSafeInteger(host.totalMemoryBytes) || host.totalMemoryBytes <= 0
    || !Number.isSafeInteger(host.freeMemoryBytes) || host.freeMemoryBytes < 0 || host.freeMemoryBytes > host.totalMemoryBytes
    || !Number.isFinite(host.cpuUtilizationPercent) || host.cpuUtilizationPercent < 0 || host.cpuUtilizationPercent > 100
    || !Number.isSafeInteger(host.sampleMs) || host.sampleMs < 100 || host.sampleMs > 5_000) {
    throw new Error('fleet host capacity measurement is invalid');
  }
  const denialReasons = [];
  if (requestedEmulators > maximumResidentEmulators) denialReasons.push('fleet_limit_exceeded');
  if (host.freeMemoryBytes < minimumFreeMemoryBytes) denialReasons.push('memory_headroom_insufficient');
  if (host.cpuUtilizationPercent > maximumCpuUtilizationPercent) denialReasons.push('cpu_headroom_insufficient');
  return {
    type: 'agentenvelope.mobileFleetHostCapacityReport',
    version: 1,
    runId,
    completedAt,
    status: denialReasons.length ? 'denied' : 'admitted',
    requestedEmulators,
    policy: { maximumResidentEmulators, minimumFreeMemoryBytes, maximumCpuUtilizationPercent },
    host,
    denialReasons,
    recommendation: denialReasons.length ? 'reduce_or_distribute_fleet' : null,
  };
}

function failureReason(error) {
  const message = error instanceof Error ? error.message : '';
  if (/boot is incomplete/iu.test(message)) return 'boot_incomplete';
  if (/port could not be cleared/iu.test(message)) return 'port_unavailable';
  if (/health checks/iu.test(message)) return 'health_check_failed';
  return 'startup_failed';
}

function passedOutcome(device, value) {
  if (value?.serial !== device.serial || value?.avdName !== device.avdName || !BOOT_MODES.has(value?.bootMode)) {
    return { ...device, status: 'failed', failureReason: 'invalid_start_result' };
  }
  return {
    ...device,
    status: 'passed',
    bootMode: value.bootMode,
    snapshotId: value.snapshotId ?? null,
    health: {
      healthy: value.health?.healthy === true,
      state: value.health?.state ?? null,
      bootCompleted: value.health?.bootCompleted === true,
      activityManagerReady: value.health?.activityManagerReady === true,
    },
  };
}

export async function runFleetBatches({ items, batchSize = 5, operation, beforeBatch = null }) {
  if (!Array.isArray(items) || !items.length) throw new Error('fleet batch items are required');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 20) {
    throw new Error('fleet batch size must be between one and twenty');
  }
  if (typeof operation !== 'function') throw new Error('fleet batch operation is required');
  if (beforeBatch !== null && typeof beforeBatch !== 'function') throw new Error('fleet batch admission must be a function');
  const results = [];
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batch = items.slice(offset, offset + batchSize);
    await beforeBatch?.({ offset, batchSize: batch.length, totalItems: items.length });
    results.push(...await Promise.allSettled(batch.map((item, index) => operation(item, offset + index))));
  }
  return results;
}

export async function startEmulatorFleet({ controllers, batchSize = 5, beforeBatch = null }) {
  if (!Array.isArray(controllers) || !controllers.length || controllers.some((controller) => typeof controller?.start !== 'function')) {
    throw new Error('emulator controllers are required');
  }
  return runFleetBatches({ items: controllers, batchSize, operation: (controller) => controller.start(), beforeBatch });
}

export function createFleetStartupReport({ runId, fleetConfig, starts, completedAt = new Date().toISOString() }) {
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(runId)) throw new Error('fleet startup run id is invalid');
  const fleet = validateEmulatorFleetConfig(fleetConfig);
  if (!Array.isArray(starts) || starts.length !== fleet.devices.length) {
    throw new Error('fleet startup results do not match the configured devices');
  }
  if (typeof completedAt !== 'string' || !Number.isFinite(Date.parse(completedAt))) {
    throw new Error('fleet startup completion time is invalid');
  }
  const devices = starts.map((result, index) => {
    const device = fleet.devices[index];
    if (result?.status === 'fulfilled') return passedOutcome(device, result.value);
    if (result?.status === 'rejected') return { ...device, status: 'failed', failureReason: failureReason(result.reason) };
    return { ...device, status: 'failed', failureReason: 'invalid_start_result' };
  });
  const passed = devices.filter((device) => device.status === 'passed').length;
  const failed = devices.length - passed;
  return {
    type: 'agentenvelope.mobileEmulatorFleetStartupReport',
    version: 1,
    runId,
    completedAt,
    status: failed ? 'failed' : 'passed',
    outcomeCounts: { passed, failed },
    devices,
  };
}

function preflightFailureReason(error) {
  const message = error instanceof Error ? error.message : '';
  if (/timeout/iu.test(message)) return 'preflight_timeout';
  if (/hierarchy|UI Automator/iu.test(message)) return 'observation_unavailable';
  if (/Command failed|device .* not found/iu.test(message)) return 'device_command_failed';
  return 'preflight_failed';
}

export function createFleetPreflightReport({ runId, fleetConfig, preflights, completedAt = new Date().toISOString() }) {
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(runId)) throw new Error('fleet preflight run id is invalid');
  const fleet = validateEmulatorFleetConfig(fleetConfig);
  if (!Array.isArray(preflights) || preflights.length !== fleet.devices.length) {
    throw new Error('fleet preflight results do not match the configured devices');
  }
  if (typeof completedAt !== 'string' || !Number.isFinite(Date.parse(completedAt))) {
    throw new Error('fleet preflight completion time is invalid');
  }
  const devices = preflights.map((result, index) => {
    const device = fleet.devices[index];
    if (result?.status === 'fulfilled' && result.value?.deviceId === device.deviceId) {
      return { deviceId: device.deviceId, avdName: device.avdName, serial: device.serial, status: 'passed' };
    }
    return {
      deviceId: device.deviceId,
      avdName: device.avdName,
      serial: device.serial,
      status: 'failed',
      failureReason: result?.status === 'rejected' ? preflightFailureReason(result.reason) : 'invalid_preflight_result',
    };
  });
  const passed = devices.filter((device) => device.status === 'passed').length;
  const failed = devices.length - passed;
  return {
    type: 'agentenvelope.mobileEmulatorFleetPreflightReport',
    version: 1,
    runId,
    completedAt,
    status: failed ? 'failed' : 'passed',
    outcomeCounts: { passed, failed },
    devices,
  };
}
