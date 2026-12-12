import { existsSync } from 'node:fs';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { loadReplayBundle, writeReplayOutcome } from '../src/evidence/replay-bundle.js';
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

async function latestBundleRef(rootDirectory) {
  const findings = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.name === 'finding.json') findings.push({ path, modified: (await stat(path)).mtimeMs });
    }
  }
  await visit(rootDirectory);
  const latest = findings.sort((a, b) => b.modified - a.modified)[0];
  if (!latest) throw new Error('no finalized finding bundle is available for replay');
  return relative(rootDirectory, dirname(latest.path)).split(sep).join('/');
}

const evidenceDirectory = resolve(process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'));
const bundleRef = process.argv[2]?.trim() || process.env.AE_REPLAY_BUNDLE?.trim() || await latestBundleRef(evidenceDirectory);
const source = await loadReplayBundle({ rootDirectory: evidenceDirectory, bundleRef });
if (source.finding.replay?.tool !== 'test_run_fault_fixture') throw new Error('replay bundle is not an Android fault-fixture finding');

const deviceId = source.finding.replay.input.deviceId;
const serial = process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554';
const expectedSnapshotId = source.evidence.observed.avdSnapshotId;
if (!expectedSnapshotId) throw new Error('replay source does not name an AVD snapshot');
const device = new AdbAndroidDevice({
  deviceId,
  serial,
  adbPath: adbPath(),
  avdSnapshotId: expectedSnapshotId,
});
await device.assertReady();
await device.restoreSnapshot(expectedSnapshotId);
const current = await device.inspectFaultFixtureIdentity(source.finding.replay.input);
const expectedBuild = source.evidence.observed.buildFingerprint;
if (!expectedBuild || current.buildFingerprint !== expectedBuild) {
  throw new Error(`Android build fingerprint does not match replay source: expected ${expectedBuild}, got ${current.buildFingerprint}`);
}
if (current.avdName !== source.evidence.observed.avdName) {
  throw new Error(`Android AVD does not match replay source: expected ${source.evidence.observed.avdName}, got ${current.avdName}`);
}
if (JSON.stringify(current.testedApks) !== JSON.stringify(source.evidence.observed.testedApks)) {
  throw new Error('tested APK hashes do not match the replay source');
}

const observerKeyFile = resolve(process.env.AE_OBSERVER_KEY_FILE?.trim() || join(process.cwd(), 'data', 'demo-observer.key'));
if (!existsSync(observerKeyFile)) {
  await mkdir(dirname(observerKeyFile), { recursive: true });
  await writeFile(observerKeyFile, `${DEMO_OBSERVER_KEY}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}
const observer = new ObserverProcessClient({
  observerId: `observer-${deviceId}`,
  campaignId: source.finding.replay.campaignId,
  deviceId,
  serial,
  adbPath: adbPath(),
  evidenceDirectory,
  observerKeyFile,
  avdSnapshotId: expectedSnapshotId,
});
const executionStore = new FileTransactionalExecutionStore({
  path: join(process.cwd(), 'data', 'android-replay-execution-state.json'),
});

try {
  const { gateway } = createDemoRuntime({
    device,
    consumptionStore: executionStore,
    actionIndexStore: executionStore,
    observer,
  });
  const result = await gateway.runFaultFixture({
    deviceId,
    fixtureId: source.finding.replay.input.fixtureId,
    mode: source.finding.replay.input.mode,
  });
  const reproduced = result.faultDetected === true
    && result.finding?.classification === source.finding.classification;
  const outcome = {
    type: 'agentenvelope.mobileReplayOutcome',
    version: 1,
    sourceFindingId: source.finding.findingId,
    sourceBundleRef: bundleRef,
    verifiedSourceEvidence: true,
    buildFingerprintMatched: true,
    avdSnapshotRestored: expectedSnapshotId,
    testedApkHashesMatched: true,
    reproduced,
    replayedAt: new Date().toISOString(),
    result: {
      recordId: result.recordId,
      evidenceId: result.evidence?.evidenceId ?? null,
      findingId: result.finding?.findingId ?? null,
      classification: result.finding?.classification ?? null,
      artifactBundleRef: result.evidence?.artifactBundle?.bundleRef ?? null,
    },
  };
  const outcomePath = await writeReplayOutcome({ directory: source.directory, outcome });
  console.log(JSON.stringify({ ...outcome, outcomePath }, null, 2));
  if (!reproduced) process.exitCode = 1;
} finally {
  await observer.close();
}
