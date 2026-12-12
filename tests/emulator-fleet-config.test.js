import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { loadEmulatorFleetConfig, validateEmulatorFleetConfig } from '../src/fleet/emulator-fleet-config.js';

function config() {
  return {
    type: 'agentenvelope.mobileEmulatorFleet',
    version: 1,
    devices: [
      {
        deviceId: 'device-01',
        avdName: 'Medium_Phone_API_35',
        serial: 'emulator-5554',
        snapshotId: 'ae-mobile-baseline-v1',
        readOnly: true,
        personaId: 'routine-commuter-v1',
        deviceProfileId: 'android-api-35-medium',
      },
      {
        deviceId: 'device-02',
        avdName: 'Medium_Phone_API_35',
        serial: 'emulator-5556',
        snapshotId: 'ae-mobile-baseline-v1',
        readOnly: true,
        personaId: 'field-worker-v1',
        deviceProfileId: 'android-api-35-medium',
      },
    ],
  };
}

test('emulator fleet configuration binds unique devices to deterministic ports', () => {
  const checked = validateEmulatorFleetConfig(config());
  assert.deepEqual(checked.devices.map(({ deviceId, serial }) => ({ deviceId, serial })), [
    { deviceId: 'device-01', serial: 'emulator-5554' },
    { deviceId: 'device-02', serial: 'emulator-5556' },
  ]);
});

test('example fleet configuration retains the proven three distinct AVD profiles', async () => {
  const checked = await loadEmulatorFleetConfig(join(process.cwd(), 'config', 'fleet-emulators.example.json'));
  assert.deepEqual(checked.devices.map(({ deviceId, avdName, serial, personaId, deviceProfileId }) => ({
    deviceId,
    avdName,
    serial,
    personaId,
    deviceProfileId,
  })), [
    {
      deviceId: 'device-01',
      avdName: 'Medium_Phone_API_35',
      serial: 'emulator-5554',
      personaId: 'routine-commuter-v1',
      deviceProfileId: 'android-api-35-medium',
    },
    {
      deviceId: 'device-02',
      avdName: 'Pixel_3a',
      serial: 'emulator-5556',
      personaId: 'field-worker-v1',
      deviceProfileId: 'android-api-36-pixel-3a',
    },
    {
      deviceId: 'device-03',
      avdName: 'Small_Phone',
      serial: 'emulator-5558',
      personaId: 'social-user-v1',
      deviceProfileId: 'android-api-36-small',
    },
  ]);
});

test('five-device fleet configuration assigns every demonstrator persona to a distinct AVD and port', async () => {
  const path = join(process.cwd(), 'config', 'fleet-emulators.five.example.json');
  const fleet = await loadEmulatorFleetConfig(path);
  assert.equal(fleet.devices.length, 5);
  assert.equal(new Set(fleet.devices.map((device) => device.avdName)).size, 5);
  assert.equal(new Set(fleet.devices.map((device) => device.serial)).size, 5);
  assert.equal(new Set(fleet.devices.map((device) => device.personaId)).size, 5);
});

test('ten-device fleet configuration uses distinct AVDs and two complete persona rotations', async () => {
  const path = join(process.cwd(), 'config', 'fleet-emulators.ten.example.json');
  const fleet = await loadEmulatorFleetConfig(path);
  assert.equal(fleet.devices.length, 10);
  assert.equal(new Set(fleet.devices.map((device) => device.avdName)).size, 10);
  assert.equal(new Set(fleet.devices.map((device) => device.serial)).size, 10);
  assert.deepEqual(
    fleet.devices.slice(0, 5).map((device) => device.personaId),
    fleet.devices.slice(5).map((device) => device.personaId),
  );
  assert.equal(fleet.devices.at(-1).serial, 'emulator-5572');
});

test('twenty-device fleet configuration reaches the target with distinct AVDs, ports and repeated persona coverage', async () => {
  const path = join(process.cwd(), 'config', 'fleet-emulators.twenty.example.json');
  const fleet = await loadEmulatorFleetConfig(path);
  assert.equal(fleet.devices.length, 20);
  assert.equal(new Set(fleet.devices.map((device) => device.deviceId)).size, 20);
  assert.equal(new Set(fleet.devices.map((device) => device.avdName)).size, 20);
  assert.equal(new Set(fleet.devices.map((device) => device.serial)).size, 20);
  assert.equal(new Set(fleet.devices.map((device) => device.personaId)).size, 5);
  assert.equal(fleet.devices.at(-1).serial, 'emulator-5592');
});

test('repeated AVD instances must all be read-only', () => {
  const value = config();
  value.devices[1].readOnly = false;
  assert.throws(() => validateEmulatorFleetConfig(value), /every repeated AVD instance must be read-only/);
});

test('emulator fleet configuration rejects duplicate identities and unsafe ports', () => {
  const duplicate = config();
  duplicate.devices[1].deviceId = 'device-01';
  assert.throws(() => validateEmulatorFleetConfig(duplicate), /invalid or duplicated/);
  const unsafePort = config();
  unsafePort.devices[1].serial = 'emulator-5555';
  assert.throws(() => validateEmulatorFleetConfig(unsafePort), /even port/);
});

test('emulator fleet configuration rejects unknown fields', () => {
  const value = config();
  value.devices[0].command = 'arbitrary';
  assert.throws(() => validateEmulatorFleetConfig(value), /field is not allowed/);
});
