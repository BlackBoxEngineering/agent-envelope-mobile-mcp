import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { FileEvidenceStore } from '../src/evidence/file-store.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { createPersonaPlannerFromEnvironment } from '../src/persona/config.js';
import { loadPersonaProfile } from '../src/persona/profile.js';
import { UnattendedPersonaRunner } from '../src/persona/runner.js';
import { PersonaRuntime } from '../src/persona/runtime.js';

function adbPath() {
  if (process.env.AE_ADB_PATH?.trim()) return process.env.AE_ADB_PATH.trim();
  const sdkRoot = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
  const candidates = [
    sdkRoot ? join(sdkRoot, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : null,
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? 'adb';
}

const profile = await loadPersonaProfile(
  process.env.AE_PERSONA_FILE?.trim() || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'),
);
const deviceId = process.env.AE_DEVICE_ID?.trim() || 'device-01';
const serial = process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554';
const device = new AdbAndroidDevice({ deviceId, serial, adbPath: adbPath() });
await device.assertReady();
const executionStore = new FileTransactionalExecutionStore({
  path: join(process.cwd(), 'data', 'android-persona-execution-state.json'),
});
const evidenceStore = new FileEvidenceStore({
  rootDirectory: process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'),
});
const { gateway, governance } = createDemoRuntime({
  device,
  consumptionStore: executionStore,
  actionIndexStore: executionStore,
  evidenceStore,
  destinations: { home: 'https://example.com/' },
});
const planner = createPersonaPlannerFromEnvironment({ ...process.env, AE_AI_PROVIDER: 'bedrock' });
const persona = new PersonaRuntime({ gateway, planner, destinationIds: ['home'], stateStore: executionStore });
const now = Date.now();
let step = null;
const runner = new UnattendedPersonaRunner({ runtime: persona });
const runnerResult = await runner.run({
  deviceId,
  profile,
  seed: process.env.AE_PERSONA_SEED?.trim() || 'android-bedrock-persona-seed',
  startedAt: new Date(now - 4 * 60 * 1000).toISOString(),
  maxSteps: 1,
  uiStateProvider: () => device.snapshot(),
  onStep: (result) => { step = result; },
});
if (!step) throw new Error(`persona runner stopped without executing a step: ${runnerResult.status}`);

console.log(JSON.stringify({
  runnerStatus: runnerResult.status,
  status: step.status,
  schedule: step.schedule,
  planner: step.planner,
  governedResult: step.result ? {
    admitted: step.result.admitted,
    passed: step.result.passed,
    recordId: step.result.recordId,
    evidenceId: step.result.evidence.evidenceId,
    artifactBundle: step.result.evidence.artifactBundle,
    observed: step.result.evidence.observed,
  } : null,
  witness: governance.getWitnessStatus(),
}, null, 2));
