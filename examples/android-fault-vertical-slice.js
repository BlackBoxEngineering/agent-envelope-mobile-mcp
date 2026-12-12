import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { FileEvidenceStore } from '../src/evidence/file-store.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';

function adbPath() {
  if (process.env.AE_ADB_PATH?.trim()) return process.env.AE_ADB_PATH.trim();
  const sdkRoot = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
  const candidates = [
    sdkRoot ? join(sdkRoot, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : null,
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? 'adb';
}

const serial = process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554';
const device = new AdbAndroidDevice({ deviceId: 'device-01', serial, adbPath: adbPath() });
await device.assertReady();
const executionStore = new FileTransactionalExecutionStore({
  path: process.env.AE_EXECUTION_STATE_FILE?.trim() || join(process.cwd(), 'data', 'android-fault-execution-state.json'),
});
const evidenceStore = new FileEvidenceStore({
  rootDirectory: process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'),
});
const { gateway, governance } = createDemoRuntime({
  device,
  consumptionStore: executionStore,
  actionIndexStore: executionStore,
  evidenceStore,
});
const result = await gateway.runFaultFixture({
  deviceId: 'device-01',
  fixtureId: 'agent-envelope-fault-v1',
  mode: process.env.AE_FAULT_MODE?.trim() || 'crash',
});

console.log(JSON.stringify({
  passed: result.passed,
  faultDetected: result.faultDetected,
  recordId: result.recordId,
  evidenceId: result.evidence.evidenceId,
  artifactBundle: result.evidence.artifactBundle,
  observed: result.evidence.observed,
  finding: result.finding,
  witness: governance.getWitnessStatus(),
}, null, 2));
