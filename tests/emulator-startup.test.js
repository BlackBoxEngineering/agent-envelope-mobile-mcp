import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createFleetHostCapacityReport,
  createFleetPreflightReport,
  createFleetStartupReport,
  measureFleetHostResources,
  startEmulatorFleet,
} from '../src/fleet/emulator-startup.js';

const fleetConfig = {
  type: 'agentenvelope.mobileEmulatorFleet',
  version: 1,
  devices: Array.from({ length: 5 }, (_, index) => ({
    deviceId: `device-0${index + 1}`,
    avdName: `AgentEnvelope_Mobile_0${index + 1}`,
    serial: `emulator-${5554 + index * 2}`,
    snapshotId: null,
    readOnly: false,
    personaId: `persona-${index + 1}`,
    deviceProfileId: 'android-api-35-medium',
  })),
};

test('emulator fleet startup preserves order and bounds concurrent cold boots', async () => {
  let active = 0;
  let maximumActive = 0;
  const releases = [];
  const controllers = fleetConfig.devices.map((device) => ({
    start: async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => releases.push(resolve));
      active -= 1;
      return {
        serial: device.serial,
        avdName: device.avdName,
        bootMode: 'cold',
        health: { healthy: true, state: 'device', bootCompleted: true, activityManagerReady: true },
      };
    },
  }));

  const pending = startEmulatorFleet({ controllers, batchSize: 2 });
  for (const expectedBatchSize of [2, 2, 1]) {
    while (releases.length < expectedBatchSize) await new Promise((resolve) => setImmediate(resolve));
    releases.splice(0).forEach((release) => release());
  }
  const results = await pending;

  assert.equal(maximumActive, 2);
  assert.deepEqual(results.map((result) => result.status), Array(5).fill('fulfilled'));
  assert.deepEqual(results.map((result) => result.value.serial), fleetConfig.devices.map((device) => device.serial));
});

test('emulator fleet startup checks admission before every batch', async () => {
  const checks = [];
  const started = [];
  const controllers = fleetConfig.devices.map((device) => ({
    start: async () => {
      started.push(device.deviceId);
      return {
        serial: device.serial,
        avdName: device.avdName,
        bootMode: 'cold',
        health: { healthy: true, state: 'device', bootCompleted: true, activityManagerReady: true },
      };
    },
  }));

  const results = await startEmulatorFleet({
    controllers,
    batchSize: 2,
    beforeBatch: async (batch) => checks.push(batch),
  });

  assert.equal(results.length, 5);
  assert.deepEqual(started, fleetConfig.devices.map((device) => device.deviceId));
  assert.deepEqual(checks, [
    { offset: 0, batchSize: 2, totalItems: 5 },
    { offset: 2, batchSize: 2, totalItems: 5 },
    { offset: 4, batchSize: 1, totalItems: 5 },
  ]);
});

test('fleet host measurement derives bounded CPU and memory evidence', async () => {
  const snapshots = [
    [{ times: { user: 10, nice: 0, sys: 10, idle: 80, irq: 0 } }],
    [{ times: { user: 30, nice: 0, sys: 20, idle: 150, irq: 0 } }],
  ];
  const measurement = await measureFleetHostResources({
    cpuReader: () => snapshots.shift(),
    freeMemoryReader: () => 64 * 1024 ** 3,
    totalMemoryReader: () => 128 * 1024 ** 3,
    parallelismReader: () => 24,
    wait: async () => {},
    sampleMs: 500,
  });

  assert.deepEqual(measurement, {
    logicalProcessorCount: 24,
    totalMemoryBytes: 128 * 1024 ** 3,
    freeMemoryBytes: 64 * 1024 ** 3,
    cpuUtilizationPercent: 30,
    sampleMs: 500,
  });
});

test('fleet host capacity denies an unproven fleet before emulator startup', () => {
  const report = createFleetHostCapacityReport({
    runId: 'ae-fleet-capacity-test',
    requestedEmulators: 10,
    maximumResidentEmulators: 5,
    minimumFreeMemoryBytes: 16 * 1024 ** 3,
    maximumCpuUtilizationPercent: 80,
    measurement: {
      logicalProcessorCount: 24,
      totalMemoryBytes: 128 * 1024 ** 3,
      freeMemoryBytes: 12 * 1024 ** 3,
      cpuUtilizationPercent: 90,
      sampleMs: 500,
    },
    completedAt: '2026-09-27T18:00:00.000Z',
  });

  assert.equal(report.status, 'denied');
  assert.deepEqual(report.denialReasons, [
    'fleet_limit_exceeded',
    'memory_headroom_insufficient',
    'cpu_headroom_insufficient',
  ]);
  assert.equal(report.recommendation, 'reduce_or_distribute_fleet');
  assert.equal(JSON.stringify(report).includes('hostname'), false);
});

test('fleet host capacity admits a proven five-device envelope', () => {
  const report = createFleetHostCapacityReport({
    runId: 'ae-fleet-capacity-test',
    requestedEmulators: 5,
    measurement: {
      logicalProcessorCount: 24,
      totalMemoryBytes: 128 * 1024 ** 3,
      freeMemoryBytes: 64 * 1024 ** 3,
      cpuUtilizationPercent: 25,
      sampleMs: 500,
    },
    completedAt: '2026-09-27T18:00:00.000Z',
  });

  assert.equal(report.status, 'admitted');
  assert.deepEqual(report.denialReasons, []);
  assert.equal(report.recommendation, null);
});

test('fleet startup report retains bounded failure reasons without exception text', () => {
  const starts = fleetConfig.devices.map((device, index) => index === 3
    ? { status: 'rejected', reason: new Error('Android emulator failed health checks (cold: Android boot is incomplete) secret-path') }
    : {
      status: 'fulfilled',
      value: {
        serial: device.serial,
        avdName: device.avdName,
        bootMode: 'cold',
        health: { healthy: true, state: 'device', bootCompleted: true, activityManagerReady: true },
      },
    });

  const report = createFleetStartupReport({
    runId: 'ae-fleet-startup-test',
    fleetConfig,
    starts,
    completedAt: '2026-09-27T16:00:00.000Z',
  });

  assert.equal(report.status, 'failed');
  assert.deepEqual(report.outcomeCounts, { passed: 4, failed: 1 });
  assert.equal(report.devices[3].failureReason, 'boot_incomplete');
  assert.equal(JSON.stringify(report).includes('secret-path'), false);
});

test('fleet startup report rejects malformed results', async () => {
  assert.throws(() => createFleetStartupReport({
    runId: 'ae-fleet-startup-test',
    fleetConfig,
    starts: [],
  }), /do not match/);
  await assert.rejects(startEmulatorFleet({ controllers: [{ start() {} }], batchSize: 21 }), /between one and twenty/);
});

test('fleet preflight report retains only bounded per-device outcomes', () => {
  const preflights = fleetConfig.devices.map((device, index) => index === 1
    ? { status: 'rejected', reason: new Error('Command failed with private device output') }
    : { status: 'fulfilled', value: { deviceId: device.deviceId, privateState: 'not retained' } });

  const report = createFleetPreflightReport({
    runId: 'ae-fleet-preflight-test',
    fleetConfig,
    preflights,
    completedAt: '2026-09-27T16:30:00.000Z',
  });

  assert.equal(report.status, 'failed');
  assert.deepEqual(report.outcomeCounts, { passed: 4, failed: 1 });
  assert.equal(report.devices[1].failureReason, 'device_command_failed');
  assert.equal(JSON.stringify(report).includes('private device output'), false);
  assert.equal(JSON.stringify(report).includes('privateState'), false);
});
