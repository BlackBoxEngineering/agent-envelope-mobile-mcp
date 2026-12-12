import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AdbAndroidDevice } from '../src/device/adb-android.js';

function adbPath() {
  if (process.env.AE_ADB_PATH?.trim()) return process.env.AE_ADB_PATH.trim();
  const sdkRoot = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
  const candidates = [
    sdkRoot ? join(sdkRoot, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : null,
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? 'adb';
}

const snapshotId = process.argv[2]?.trim() || process.env.AE_AVD_SNAPSHOT_ID?.trim() || 'ae-mobile-baseline-v1';
const device = new AdbAndroidDevice({
  deviceId: process.env.AE_DEVICE_ID?.trim() || 'device-01',
  serial: process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554',
  adbPath: adbPath(),
  avdSnapshotId: snapshotId,
});
await device.assertReady();
const result = await device.saveSnapshot(snapshotId);
console.log(JSON.stringify(result, null, 2));
