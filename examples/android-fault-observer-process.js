import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';

const DEMO_OBSERVER_KEY = `0x${'44'.repeat(32)}`;

function adbPath() {
  if (process.env.AE_ADB_PATH?.trim()) return process.env.AE_ADB_PATH.trim();
  const sdkRoot = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
  const candidates = [
    sdkRoot ? join(sdkRoot, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : null,
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? 'adb';
}

const deviceId = process.env.AE_DEVICE_ID?.trim() || 'device-01';
const serial = process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554';
const avdSnapshotId = process.env.AE_AVD_SNAPSHOT_ID?.trim() || null;
const evidenceDirectory = resolve(process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'));
const observerKeyFile = resolve(process.env.AE_OBSERVER_KEY_FILE?.trim() || join(process.cwd(), 'data', 'demo-observer.key'));
if (!existsSync(observerKeyFile)) {
  await mkdir(dirname(observerKeyFile), { recursive: true });
  await writeFile(observerKeyFile, `${DEMO_OBSERVER_KEY}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

const device = new AdbAndroidDevice({ deviceId, serial, adbPath: adbPath(), avdSnapshotId });
await device.assertReady();
const observer = new ObserverProcessClient({
  observerId: `observer-${deviceId}`,
  campaignId: 'campaign-demo-1',
  deviceId,
  serial,
  adbPath: adbPath(),
  evidenceDirectory,
  observerKeyFile,
  avdSnapshotId,
});
const executionStore = new FileTransactionalExecutionStore({
  path: join(process.cwd(), 'data', 'android-observer-process-execution-state.json'),
});

try {
  const { gateway, governance } = createDemoRuntime({
    device,
    consumptionStore: executionStore,
    actionIndexStore: executionStore,
    observer,
  });
  const result = await gateway.runFaultFixture({
    deviceId,
    fixtureId: 'agent-envelope-fault-v1',
    mode: process.env.AE_FAULT_MODE?.trim() || 'crash',
  });
  console.log(JSON.stringify({
    passed: result.passed,
    faultDetected: result.faultDetected,
    observerProcess: true,
    gatewayProcessId: process.pid,
    observerProcessId: observer.processId,
    recordId: result.recordId,
    evidenceId: result.evidence?.evidenceId ?? null,
    artifactBundle: result.evidence?.artifactBundle ?? null,
    finding: result.finding,
    witness: governance.getWitnessStatus(),
  }, null, 2));
} finally {
  await observer.close();
}
