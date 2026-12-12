import { readFile } from 'node:fs/promises';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_AVD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ALLOWED_DEVICE_KEYS = new Set(['deviceId', 'avdName', 'serial', 'snapshotId', 'readOnly', 'personaId', 'deviceProfileId']);

function emulatorPort(serial) {
  const match = serial?.match(/^emulator-(\d{4})$/);
  const port = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(port) || port < 5554 || port > 5682 || port % 2 !== 0) {
    throw new Error(`fleet emulator serial must contain an even port from 5554 to 5682: ${serial}`);
  }
  return port;
}

export function validateEmulatorFleetConfig(config) {
  if (config?.type !== 'agentenvelope.mobileEmulatorFleet' || config.version !== 1) {
    throw new Error('emulator fleet configuration has an unsupported format');
  }
  if (!Array.isArray(config.devices) || config.devices.length < 2 || config.devices.length > 20) {
    throw new Error('emulator fleet must contain between two and twenty devices');
  }
  const deviceIds = new Set();
  const serials = new Set();
  const avdCounts = new Map();
  const devices = config.devices.map((device, index) => {
    const unknown = Object.keys(device ?? {}).find((key) => !ALLOWED_DEVICE_KEYS.has(key));
    if (unknown) throw new Error(`emulator fleet device field is not allowed: ${unknown}`);
    if (!SAFE_ID.test(device?.deviceId ?? '') || deviceIds.has(device.deviceId)) {
      throw new Error(`emulator fleet device id is invalid or duplicated at index ${index}`);
    }
    if (!SAFE_AVD.test(device.avdName ?? '')) throw new Error(`emulator fleet AVD name is invalid: ${device?.avdName}`);
    if (device.snapshotId !== null && device.snapshotId !== undefined && !SAFE_AVD.test(device.snapshotId)) {
      throw new Error(`emulator fleet snapshot id is invalid: ${device.snapshotId}`);
    }
    if (typeof device.readOnly !== 'boolean') throw new Error(`emulator fleet readOnly flag is required: ${device.deviceId}`);
    if (!SAFE_ID.test(device.personaId ?? '')) throw new Error(`emulator fleet persona id is invalid: ${device?.personaId}`);
    if (!SAFE_ID.test(device.deviceProfileId ?? '')) throw new Error(`emulator fleet device profile id is invalid: ${device?.deviceProfileId}`);
    emulatorPort(device.serial);
    if (serials.has(device.serial)) throw new Error(`emulator fleet serial is duplicated: ${device.serial}`);
    deviceIds.add(device.deviceId);
    serials.add(device.serial);
    avdCounts.set(device.avdName, (avdCounts.get(device.avdName) ?? 0) + 1);
    return {
      deviceId: device.deviceId,
      avdName: device.avdName,
      serial: device.serial,
      snapshotId: device.snapshotId ?? null,
      readOnly: device.readOnly,
      personaId: device.personaId,
      deviceProfileId: device.deviceProfileId,
    };
  });
  for (const device of devices) {
    if (avdCounts.get(device.avdName) > 1 && !device.readOnly) {
      throw new Error(`every repeated AVD instance must be read-only: ${device.avdName}`);
    }
  }
  return { type: config.type, version: 1, devices };
}

export async function loadEmulatorFleetConfig(path) {
  if (!path?.trim()) throw new Error('emulator fleet configuration path is required');
  return validateEmulatorFleetConfig(JSON.parse(await readFile(path, 'utf8')));
}
