import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AndroidEmulatorController } from './emulator-controller.js';

function sdkRoot() {
  return process.env.ANDROID_HOME?.trim()
    || process.env.ANDROID_SDK_ROOT?.trim()
    || (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : null);
}

function executable(name) {
  const root = sdkRoot();
  if (!root) throw new Error('Android SDK path is unavailable');
  const path = join(root, name);
  if (!existsSync(path)) throw new Error(`Android SDK executable does not exist: ${path}`);
  return path;
}

export function resolveEmulatorPath() {
  return process.env.AE_EMULATOR_PATH?.trim()
    || executable(join('emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator'));
}

export function createEmulatorControllerFromEnvironment(overrides = {}) {
  return new AndroidEmulatorController({
    avdName: process.env.AE_AVD_NAME?.trim() || 'Medium_Phone_API_35',
    serial: process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554',
    snapshotId: process.env.AE_AVD_SNAPSHOT_ID?.trim() || null,
    readOnly: process.env.AE_AVD_READ_ONLY?.trim().toLowerCase() === 'true',
    emulatorPath: resolveEmulatorPath(),
    adbPath: process.env.AE_ADB_PATH?.trim() || executable(join('platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')),
    bootTimeoutMs: Number(process.env.AE_EMULATOR_BOOT_TIMEOUT_MS?.trim() || 120_000),
    ...overrides,
  });
}
