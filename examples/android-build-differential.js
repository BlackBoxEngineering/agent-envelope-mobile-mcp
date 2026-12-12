import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { compareCoverageBuilds } from '../src/coverage/differential.js';
import { createCoverageMatrix } from '../src/coverage/matrix.js';
import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';

const execFileAsync = promisify(execFile);
const fixtureRoot = resolve(process.env.AE_DIFFERENTIAL_FIXTURE_ROOT?.trim()
  || join(process.cwd(), 'fixtures', 'android-fault-app'));
const baselineApk = join(fixtureRoot, 'app', 'build', 'outputs', 'apk', 'baseline', 'debug', 'app-baseline-debug.apk');
const candidateApk = join(fixtureRoot, 'app', 'build', 'outputs', 'apk', 'candidate', 'debug', 'app-candidate-debug.apk');
const mode = 'ui_divergence';

async function digest(path) {
  return `sha256:${createHash('sha256').update(await readFile(path)).digest('hex')}`;
}

async function ensureObserverKey(path) {
  if (!existsSync(path)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `0x${randomBytes(32).toString('hex')}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  }
}

async function saveReport(report) {
  const directory = resolve(process.env.AE_DIFFERENTIAL_REPORT_DIR?.trim()
    || join(process.cwd(), 'data', 'differential'));
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${report.trialId}.json`);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
  return path;
}

async function buildFixtures() {
  if (process.env.AE_DIFFERENTIAL_SKIP_BUILD?.trim().toLowerCase() === 'true') return;
  const java = process.env.JAVA_HOME?.trim()
    ? join(process.env.JAVA_HOME.trim(), 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    : 'java';
  const wrapperJar = join(fixtureRoot, 'gradle', 'wrapper', 'gradle-wrapper.jar');
  await execFileAsync(java, [
    '-Dorg.gradle.appname=gradlew',
    '-classpath', wrapperJar,
    'org.gradle.wrapper.GradleWrapperMain',
    ':app:assembleBaselineDebug',
    ':app:assembleCandidateDebug',
    '--no-daemon',
  ], {
    cwd: fixtureRoot,
    encoding: 'utf8',
    timeout: 10 * 60 * 1_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function resultStatus(result) {
  if (!result.evidence || result.finding?.classification === 'observation_unavailable') return 'indeterminate';
  return result.passed ? 'passed' : 'failed';
}

function actionReference(result) {
  return {
    operation: 'phone.run_fault_fixture',
    recordId: result.recordId,
    evidenceId: result.evidence?.evidenceId ?? null,
    findingId: result.finding?.findingId ?? null,
  };
}

function selectedScenario(matrix, buildId) {
  const scenario = matrix.scenarios.find((entry) => entry.selection.build === buildId);
  if (!scenario) throw new Error(`differential matrix is missing ${buildId}`);
  return scenario;
}

await buildFixtures();
const [baselineDigest, candidateDigest] = await Promise.all([digest(baselineApk), digest(candidateApk)]);
if (baselineDigest === candidateDigest) throw new Error('baseline and candidate APKs must have distinct hashes');

const emulatorController = createEmulatorControllerFromEnvironment();
const emulator = await emulatorController.start();
const deviceId = process.env.AE_DEVICE_ID?.trim() || 'device-01';
const serial = process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554';
const observerKeyFile = resolve(process.env.AE_DIFFERENTIAL_OBSERVER_KEY_FILE?.trim()
  || join(process.cwd(), 'data', 'differential', 'observer.key'));
await ensureObserverKey(observerKeyFile);
const observer = new ObserverProcessClient({
  observerId: 'observer-build-differential',
  campaignId: 'campaign-demo-1',
  deviceId,
  serial,
  adbPath: emulatorController.adbPath,
  evidenceDirectory: resolve(process.env.AE_DIFFERENTIAL_EVIDENCE_DIR?.trim()
    || join(process.cwd(), 'data', 'differential', 'evidence')),
  observerKeyFile,
  avdSnapshotId: emulator.bootMode === 'snapshot' ? emulator.snapshotId : null,
});
const executionStore = new FileTransactionalExecutionStore({
  path: resolve(process.env.AE_DIFFERENTIAL_STATE_FILE?.trim()
    || join(process.cwd(), 'data', 'differential', 'execution-state.json')),
});

try {
  const device = new AdbAndroidDevice({
    deviceId,
    serial,
    adbPath: emulatorController.adbPath,
    avdSnapshotId: emulator.bootMode === 'snapshot' ? emulator.snapshotId : null,
  });
  await device.assertReady();
  const { gateway, governance } = createDemoRuntime({
    device,
    observer,
    actionIndexStore: executionStore,
    consumptionStore: executionStore,
  });
  const plan = {
    type: 'agentenvelope.mobileCoveragePlan',
    version: 1,
    planId: 'android-build-differential-v1',
    dimensions: {
      build: [
        { id: 'baseline-build', riskWeight: 1, supported: true },
        { id: 'candidate-build', riskWeight: 2, supported: true },
      ],
      deviceProfile: [{ id: 'android-api-35-medium', riskWeight: 1, supported: true }],
      fixture: [{ id: 'agent-envelope-fault-v1', riskWeight: 1, supported: true }],
      faultMode: [{ id: mode, riskWeight: 2, supported: true }],
    },
    riskRules: [],
  };
  const matrix = createCoverageMatrix({ plan, seed: 'android-build-differential-01' });
  const trials = [];
  for (const build of [
    { buildId: 'baseline-build', apk: baselineApk, apkDigest: baselineDigest },
    { buildId: 'candidate-build', apk: candidateApk, apkDigest: candidateDigest },
  ]) {
    const installation = await execFileAsync(emulatorController.adbPath, ['-s', serial, 'install', '-r', build.apk], {
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    if (!/^Success\s*$/m.test(installation.stdout)) throw new Error(`Android rejected ${build.buildId}`);
    await execFileAsync(emulatorController.adbPath, ['-s', serial, 'logcat', '-c'], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    const result = await gateway.runFaultFixture({
      deviceId,
      fixtureId: 'agent-envelope-fault-v1',
      mode,
    });
    const scenario = selectedScenario(matrix, build.buildId);
    const observedApks = result.evidence?.observed?.testedApks ?? [];
    if (!observedApks.some((entry) => entry.sha256 === build.apkDigest)) {
      throw new Error(`observed APK hash does not match ${build.buildId}`);
    }
    trials.push({
      buildId: build.buildId,
      scenarioId: scenario.scenarioId,
      apkDigest: build.apkDigest,
      status: resultStatus(result),
      faultDetected: result.faultDetected,
      actionRef: actionReference(result),
      observedApks,
    });
  }
  const differential = compareCoverageBuilds({
    matrix,
    baselineBuildId: 'baseline-build',
    candidateBuildId: 'candidate-build',
    outcomes: trials.map((trial) => ({
      scenarioId: trial.scenarioId,
      status: trial.status,
      actionRefs: [trial.actionRef],
    })),
  });
  const report = {
    type: 'agentenvelope.mobileAndroidBuildDifferentialTrial',
    version: 1,
    trialId: `ae-build-differential-${randomUUID()}`,
    generatedAt: new Date().toISOString(),
    deviceId,
    serial,
    emulator: {
      avdName: emulator.avdName,
      bootMode: emulator.bootMode,
      snapshotId: emulator.snapshotId ?? null,
      health: emulator.health,
    },
    controlledConditions: {
      sameDevice: true,
      sameAndroidBoot: true,
      fixtureId: 'agent-envelope-fault-v1',
      mode,
    },
    trials,
    differential,
    localWitness: governance.getWitnessStatus(),
  };
  const reportPath = await saveReport(report);
  console.log(JSON.stringify({ ...report, reportPath }, null, 2));
  if (differential.counts.regression !== 1
    || trials[0].status !== 'passed'
    || trials[1].status !== 'failed') process.exitCode = 1;
} finally {
  await observer.close();
  if (process.env.AE_DIFFERENTIAL_KEEP_EMULATOR?.trim().toLowerCase() !== 'true') {
    await emulatorController.stop();
  }
}
