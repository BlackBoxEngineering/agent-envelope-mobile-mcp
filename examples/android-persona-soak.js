import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { createFleetHostCapacityReport, measureFleetHostResources } from '../src/fleet/emulator-startup.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';
import { createPersonaPlannerFromEnvironment } from '../src/persona/config.js';
import { loadPersonaProfile } from '../src/persona/profile.js';
import { UnattendedPersonaRunner } from '../src/persona/runner.js';
import { PersonaRuntime } from '../src/persona/runtime.js';
import { HostResourceMonitor } from '../src/persona/resource-monitor.js';
import { PersonaSoakSession } from '../src/persona/soak-session.js';

const DEMO_OBSERVER_KEY = `0x${'44'.repeat(32)}`;

function positiveInteger(name, fallback) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer`);
  return value;
}

function boundedInteger(name, fallback, minimum, maximum) {
  const value = positiveInteger(name, fallback);
  if (value < minimum || value > maximum) throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  return value;
}

function integerEnvironment(name, fallback, minimum, maximum) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

async function writeAtomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
  return path;
}

function soakReportDirectory() {
  return resolve(process.env.AE_SOAK_REPORT_DIR?.trim() || join(process.cwd(), 'data', 'soak'));
}

async function writeReport(report) {
  return writeAtomicJson(join(soakReportDirectory(), `${report.sessionId}.json`), report);
}

async function writeProgress(progress) {
  const configured = process.env.AE_SOAK_PROGRESS_FILE?.trim();
  const path = configured
    ? resolve(configured)
    : join(soakReportDirectory(), 'progress', `${progress.sessionId}.json`);
  return writeAtomicJson(path, progress);
}

const hostMeasurement = await measureFleetHostResources({
  sampleMs: integerEnvironment('AE_FLEET_HOST_CPU_SAMPLE_MS', 500, 100, 5_000),
});
const hostCapacity = createFleetHostCapacityReport({
  runId: `android-soak-${Date.now()}`,
  requestedEmulators: 1,
  measurement: hostMeasurement,
  maximumResidentEmulators: integerEnvironment('AE_FLEET_HOST_MAX_EMULATORS', 5, 1, 20),
  minimumFreeMemoryBytes: integerEnvironment('AE_FLEET_HOST_MIN_FREE_MEMORY_GIB', 16, 0, 1024) * 1024 ** 3,
  maximumCpuUtilizationPercent: integerEnvironment('AE_FLEET_HOST_MAX_CPU_PERCENT', 80, 1, 100),
});
if (hostCapacity.status !== 'admitted') {
  console.error(JSON.stringify(hostCapacity, null, 2));
  process.exit(1);
}

const emulatorController = createEmulatorControllerFromEnvironment();
let emulator = null;
let observer = null;
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
let progressPath = null;

try {
  emulator = await emulatorController.start();
  const deviceId = process.env.AE_DEVICE_ID?.trim() || 'device-01';
  const serial = emulator.serial;
  const evidenceDirectory = resolve(process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'));
  const observerKeyFile = resolve(process.env.AE_OBSERVER_KEY_FILE?.trim() || join(process.cwd(), 'data', 'demo-observer.key'));
  if (!existsSync(observerKeyFile)) {
    await mkdir(dirname(observerKeyFile), { recursive: true });
    await writeFile(observerKeyFile, `${DEMO_OBSERVER_KEY}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  }
  const avdSnapshotId = emulator.bootMode === 'snapshot' ? emulator.snapshotId : null;
  const device = new AdbAndroidDevice({ deviceId, serial, adbPath: emulatorController.adbPath, avdSnapshotId });
  observer = new ObserverProcessClient({
    observerId: `observer-${deviceId}`,
    campaignId: 'campaign-demo-1',
    deviceId,
    serial,
    adbPath: emulatorController.adbPath,
    evidenceDirectory,
    observerKeyFile,
    avdSnapshotId,
  });
  const executionStore = new FileTransactionalExecutionStore({
    path: resolve(process.env.AE_SOAK_STATE_FILE?.trim() || join(process.cwd(), 'data', 'android-soak-execution-state.json')),
  });
  const profile = await loadPersonaProfile(
    process.env.AE_PERSONA_FILE?.trim() || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'),
  );
  const { gateway } = createDemoRuntime({
    device,
    observer,
    actionIndexStore: executionStore,
    consumptionStore: executionStore,
    destinations: { home: 'https://example.com/' },
  });
  const preflight = await gateway.captureState({ deviceId, observationProfileId: 'ui-state-v1' });
  if (!preflight.passed) {
    throw new Error(`managed soak preflight failed: ${preflight.finding?.summary ?? preflight.finding?.classification ?? 'unknown finding'}`);
  }
  const persona = new PersonaRuntime({
    gateway,
    planner: createPersonaPlannerFromEnvironment(),
    destinationIds: ['home'],
    stateStore: executionStore,
  });
  const resourceMonitor = process.env.AE_SOAK_RESOURCE_TELEMETRY?.trim().toLowerCase() === 'false'
    ? null
    : new HostResourceMonitor({ intervalMs: boundedInteger('AE_SOAK_RESOURCE_SAMPLE_MS', 5_000, 1_000, 60_000) });
  const session = new PersonaSoakSession({
    runner: new UnattendedPersonaRunner({ runtime: persona }),
    resourceMonitor,
  });
  const now = Date.now();
  const report = await session.run({
    deviceId,
    profile,
    seed: process.env.AE_PERSONA_SEED?.trim() || 'android-soak-seed',
    startedAt: new Date(now - 4 * 60 * 1000).toISOString(),
    maxSteps: positiveInteger('AE_SOAK_MAX_STEPS', 2),
    durationMs: positiveInteger('AE_SOAK_DURATION_MS', 10 * 60 * 1000),
    uiStateProvider: () => device.snapshot(),
    signal: cancellation.signal,
    onProgress: async (progress) => {
      progressPath = await writeProgress(progress);
    },
  });
  const output = {
    ...report,
    preflight: {
      recordId: preflight.recordId,
      evidenceId: preflight.evidence.evidenceId,
      artifactBundleRef: preflight.evidence.artifactBundle?.bundleRef ?? null,
      state: preflight.state,
    },
    emulator: { avdName: emulator.avdName, bootMode: emulator.bootMode },
    hostCapacity,
  };
  const reportPath = await writeReport(output);
  if (!['completed', 'duration_elapsed'].includes(output.status)) process.exitCode = 1;
  console.log(JSON.stringify({
    type: output.type,
    version: output.version,
    sessionId: output.sessionId,
    deviceId: output.deviceId,
    personaId: output.personaId,
    startedAt: output.startedAt,
    completedAt: output.completedAt,
    durationMs: output.durationMs,
    status: output.status,
    requestedSteps: output.requestedSteps,
    executedSteps: output.executedSteps,
    skippedSteps: output.skippedSteps,
    passedSteps: output.passedSteps,
    failedSteps: output.failedSteps,
    failureReason: output.failureReason ?? null,
    timing: output.timing,
    resources: output.resources ? {
      intervalMs: output.resources.intervalMs,
      truncated: output.resources.truncated,
      summary: output.resources.summary,
    } : null,
    preflight: output.preflight,
    emulator: output.emulator,
    progressPath,
    reportPath,
  }, null, 2));
} finally {
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
  await observer?.close();
  if (emulator && process.env.AE_SOAK_KEEP_EMULATOR?.trim().toLowerCase() !== 'true') {
    await emulatorController.stop({ processId: emulator.processId });
  }
}
