import assert from 'node:assert/strict';
import test from 'node:test';

import { AndroidEmulatorController } from '../src/device/emulator-controller.js';

function harness({ initialMode = 'offline', snapshotHealthy = true, coldHealthy = true, readOnly = false } = {}) {
  let mode = initialMode;
  let now = 0;
  const launches = [];
  const runner = async (_file, args) => {
    if (args.length === 1 && args[0] === 'devices') {
      return { stdout: mode === 'offline' ? 'List of devices attached\n' : `List of devices attached\nemulator-5554\tdevice\n` };
    }
    const command = args.slice(2);
    if (command[0] === 'emu' && command[1] === 'kill') {
      if (mode === 'offline') throw new Error('device offline');
      mode = 'offline';
      return { stdout: 'OK' };
    }
    if (command[0] === 'get-state') {
      if (mode === 'offline') throw new Error('device offline');
      return { stdout: 'device\n' };
    }
    if (command.join(' ') === 'shell getprop sys.boot_completed') return { stdout: '1\n' };
    if (command.join(' ') === 'shell dumpsys activity activities') {
      const healthy = mode === 'existing' || (mode === 'snapshot' ? snapshotHealthy : coldHealthy);
      if (!healthy) throw new Error('activity manager command timed out');
      return { stdout: 'ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)\n' };
    }
    throw new Error(`unexpected command: ${command.join(' ')}`);
  };
  const launcher = async (_file, args) => {
    mode = args.includes('-snapshot') ? 'snapshot' : 'cold';
    launches.push([...args]);
    return { processId: 1000 + launches.length };
  };
  const controller = new AndroidEmulatorController({
    avdName: 'Medium_Phone_API_35',
    serial: 'emulator-5554',
    snapshotId: 'ae-mobile-baseline-v1',
    readOnly,
    emulatorPath: 'emulator',
    adbPath: 'adb',
    bootTimeoutMs: 2,
    commandTimeoutMs: 1,
    pollIntervalMs: 1,
    runner,
    launcher,
    clock: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
    isProcessAlive: () => mode !== 'offline',
  });
  return { controller, launches };
}

test('emulator controller reuses an existing healthy emulator', async () => {
  const { controller, launches } = harness({ initialMode: 'existing' });
  const result = await controller.start();

  assert.equal(result.bootMode, 'existing');
  assert.equal(result.health.activityManagerReady, true);
  assert.equal(launches.length, 0);
});

test('emulator controller starts from the requested snapshot when Android services are healthy', async () => {
  const { controller, launches } = harness();
  const result = await controller.start();

  assert.equal(result.bootMode, 'snapshot');
  assert.equal(result.snapshotId, 'ae-mobile-baseline-v1');
  assert.equal(result.attempts.length, 1);
  assert.equal(launches[0].includes('-no-window'), true);
  assert.deepEqual(launches[0].slice(0, 5), ['-avd', 'Medium_Phone_API_35', '-port', '5554', '-no-boot-anim']);
  assert.deepEqual(launches[0].slice(-2), ['-snapshot', 'ae-mobile-baseline-v1']);
});

test('emulator controller falls back to cold boot when snapshot services hang', async () => {
  const { controller, launches } = harness({ snapshotHealthy: false, coldHealthy: true });
  const result = await controller.start();

  assert.equal(result.bootMode, 'cold');
  assert.equal(result.attempts.length, 2);
  assert.match(result.attempts[0].health.reason, /timed out/);
  assert.equal(result.attempts[1].health.healthy, true);
  assert.ok(launches[1].includes('-no-snapshot-load'));
});

test('emulator controller reports both failed boot modes', async () => {
  const { controller } = harness({ snapshotHealthy: false, coldHealthy: false });
  await assert.rejects(() => controller.start(), /snapshot: activity manager command timed out; cold: activity manager command timed out/);
});

test('emulator controller rejects unsafe AVD identifiers', () => {
  assert.throws(() => new AndroidEmulatorController({
    avdName: '../unsafe',
    serial: 'emulator-5554',
    emulatorPath: 'emulator',
    adbPath: 'adb',
  }), /AVD name is invalid/);
});

test('emulator controller starts read-only instances on the port bound to their serial', async () => {
  const { controller, launches } = harness({ readOnly: true });
  await controller.start();
  assert.ok(launches[0].includes('-read-only'));
  assert.deepEqual(launches[0].slice(2, 4), ['-port', '5554']);
});

test('emulator controller rejects serials that cannot bind a safe console port', () => {
  assert.throws(() => new AndroidEmulatorController({
    avdName: 'Medium_Phone_API_35',
    serial: 'physical-device',
    emulatorPath: 'emulator',
    adbPath: 'adb',
  }), /even port/);
  assert.throws(() => new AndroidEmulatorController({
    avdName: 'Medium_Phone_API_35',
    serial: 'emulator-5555',
    emulatorPath: 'emulator',
    adbPath: 'adb',
  }), /even port/);
});
