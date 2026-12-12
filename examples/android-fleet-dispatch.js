import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  assignCoverageMatrix,
  createCoverageMatrix,
  selectCoveragePlan,
  summarizeCoverage,
} from '../src/coverage/matrix.js';
import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { CapabilityVerifyingExecutor } from '../src/device/capability-executor.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { GovernedBrowserScenarioWorker } from '../src/fleet/browser-scenario-worker.js';
import { FleetDispatcher } from '../src/fleet/dispatcher.js';
import { loadEmulatorFleetConfig } from '../src/fleet/emulator-fleet-config.js';
import {
  createFleetHostCapacityReport,
  createFleetPreflightReport,
  createFleetStartupReport,
  measureFleetHostResources,
  runFleetBatches,
  startEmulatorFleet,
} from '../src/fleet/emulator-startup.js';
import { createFleetOperatorConsole } from '../src/fleet/operator-console.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';
import { createPersonaPlannerFromEnvironment } from '../src/persona/config.js';
import { loadPersonaProfile } from '../src/persona/profile.js';
import { SeededPersonaScheduler } from '../src/persona/scheduler.js';

async function loadJson(environmentName, fallback) {
  const path = resolve(process.env[environmentName]?.trim() || join(process.cwd(), 'config', fallback));
  return JSON.parse(await readFile(path, 'utf8'));
}

async function observerKey(path) {
  if (!existsSync(path)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `0x${randomBytes(32).toString('hex')}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  }
  return path;
}

async function saveReport(report) {
  const directory = resolve(process.env.AE_FLEET_REPORT_DIR?.trim() || join(process.cwd(), 'data', 'fleet', 'reports'));
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${report.runId}.json`);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
  return path;
}

const fleetConfigPath = resolve(process.env.AE_FLEET_CONFIG_FILE?.trim() || join(process.cwd(), 'config', 'fleet-emulators.example.json'));
const sourceFleetConfig = await loadEmulatorFleetConfig(fleetConfigPath);
const sourceCoveragePlan = await loadJson('AE_COVERAGE_PLAN_FILE', join('coverage', 'android-browser-fleet-v1.json'));
const configuredPersonas = process.env.AE_COVERAGE_PERSONA_IDS?.trim();
const selectedPersonas = configuredPersonas ? configuredPersonas.split(',').map((value) => value.trim()) : null;
if (selectedPersonas && selectedPersonas.length !== sourceFleetConfig.devices.length) {
  throw new Error('AE_COVERAGE_PERSONA_IDS must select exactly one persona per configured fleet device');
}
const fleetConfig = selectedPersonas ? {
  ...sourceFleetConfig,
  devices: sourceFleetConfig.devices.map((device, index) => ({
    ...device,
    personaId: selectedPersonas[index],
  })),
} : sourceFleetConfig;
const coveragePlan = selectCoveragePlan({
  plan: sourceCoveragePlan,
  selections: selectedPersonas ? { persona: selectedPersonas } : {},
});
const networks = await loadJson('AE_NETWORKS_FILE', 'networks.example.json');
const vpnExits = await loadJson('AE_VPN_EXITS_FILE', 'vpn-exits.example.json');
const destinations = await loadJson('AE_DESTINATIONS_FILE', 'destinations.example.json');
if (typeof destinations.home !== 'string') throw new Error('fleet acceptance requires the allowlisted home destination');
const personaProfiles = {};
for (const personaId of new Set(coveragePlan.dimensions.persona.map((value) => value.id))) {
  personaProfiles[personaId] = await loadPersonaProfile(join(process.cwd(), 'config', 'personas', `${personaId}.json`));
}

const controllers = fleetConfig.devices.map((entry) => createEmulatorControllerFromEnvironment({
  avdName: entry.avdName,
  serial: entry.serial,
  snapshotId: entry.snapshotId,
  readOnly: entry.readOnly,
}));
const observers = [];
let operatorConsole = null;
const keepEmulators = process.env.AE_FLEET_KEEP_EMULATORS?.trim().toLowerCase() === 'true';
const plannerEnabled = process.env.AE_FLEET_AI_ENABLED?.trim().toLowerCase() === 'true';
const planner = plannerEnabled ? createPersonaPlannerFromEnvironment() : null;
const runId = process.env.AE_FLEET_RUN_ID?.trim() || `ae-fleet-${randomUUID()}`;
if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(runId)) throw new Error('AE_FLEET_RUN_ID is invalid');
const startupBatchSize = Number(process.env.AE_FLEET_STARTUP_BATCH_SIZE?.trim() || 5);
if (!Number.isSafeInteger(startupBatchSize) || startupBatchSize < 1 || startupBatchSize > 20) {
  throw new Error('AE_FLEET_STARTUP_BATCH_SIZE must be between one and twenty');
}
const preflightBatchSize = Number(process.env.AE_FLEET_PREFLIGHT_BATCH_SIZE?.trim() || startupBatchSize);
if (!Number.isSafeInteger(preflightBatchSize) || preflightBatchSize < 1 || preflightBatchSize > 20) {
  throw new Error('AE_FLEET_PREFLIGHT_BATCH_SIZE must be between one and twenty');
}
const hostMaximumEmulators = Number(process.env.AE_FLEET_HOST_MAX_EMULATORS?.trim() || 5);
if (!Number.isSafeInteger(hostMaximumEmulators) || hostMaximumEmulators < 1 || hostMaximumEmulators > 20) {
  throw new Error('AE_FLEET_HOST_MAX_EMULATORS must be between one and twenty');
}
const hostMinimumFreeMemoryGiB = Number(process.env.AE_FLEET_HOST_MIN_FREE_MEMORY_GIB?.trim() || 16);
if (!Number.isFinite(hostMinimumFreeMemoryGiB) || hostMinimumFreeMemoryGiB < 0 || hostMinimumFreeMemoryGiB > 1024) {
  throw new Error('AE_FLEET_HOST_MIN_FREE_MEMORY_GIB must be between zero and 1024');
}
const hostMaximumCpuPercent = Number(process.env.AE_FLEET_HOST_MAX_CPU_PERCENT?.trim() || 80);
if (!Number.isFinite(hostMaximumCpuPercent) || hostMaximumCpuPercent < 1 || hostMaximumCpuPercent > 100) {
  throw new Error('AE_FLEET_HOST_MAX_CPU_PERCENT must be between one and one hundred');
}
const hostCpuSampleMs = Number(process.env.AE_FLEET_HOST_CPU_SAMPLE_MS?.trim() || 500);
if (!Number.isSafeInteger(hostCpuSampleMs) || hostCpuSampleMs < 100 || hostCpuSampleMs > 5_000) {
  throw new Error('AE_FLEET_HOST_CPU_SAMPLE_MS must be between 100 and 5000');
}

let hostCapacity = null;
const hostCapacityChecks = [];
let startupAttempted = false;
try {
  hostCapacity = createFleetHostCapacityReport({
    runId,
    requestedEmulators: fleetConfig.devices.length,
    maximumResidentEmulators: hostMaximumEmulators,
    minimumFreeMemoryBytes: Math.round(hostMinimumFreeMemoryGiB * 1024 ** 3),
    maximumCpuUtilizationPercent: hostMaximumCpuPercent,
    measurement: await measureFleetHostResources({ sampleMs: hostCpuSampleMs }),
  });
  hostCapacityChecks.push(hostCapacity);
  if (hostCapacity.status === 'denied') {
    const reportPath = await saveReport(hostCapacity);
    console.log(JSON.stringify({ ...hostCapacity, reportPath }, null, 2));
    throw Object.assign(new Error('fleet host capacity admission denied'), { code: 'fleet_host_capacity_denied' });
  }
  startupAttempted = true;
  const starts = await startEmulatorFleet({
    controllers,
    batchSize: startupBatchSize,
    beforeBatch: async ({ offset, batchSize }) => {
      if (offset === 0) return;
      const capacity = createFleetHostCapacityReport({
        runId,
        requestedEmulators: offset + batchSize,
        maximumResidentEmulators: hostMaximumEmulators,
        minimumFreeMemoryBytes: Math.round(hostMinimumFreeMemoryGiB * 1024 ** 3),
        maximumCpuUtilizationPercent: hostMaximumCpuPercent,
        measurement: await measureFleetHostResources({ sampleMs: hostCpuSampleMs }),
      });
      hostCapacityChecks.push(capacity);
      if (capacity.status === 'denied') {
        const reportPath = await saveReport(capacity);
        console.log(JSON.stringify({ ...capacity, reportPath }, null, 2));
        throw Object.assign(new Error('fleet host capacity admission denied'), { code: 'fleet_host_capacity_denied' });
      }
    },
  });
  const startupReport = createFleetStartupReport({ runId, fleetConfig, starts });
  if (startupReport.status === 'failed') {
    const reportPath = await saveReport(startupReport);
    console.log(JSON.stringify({ ...startupReport, reportPath }, null, 2));
    throw Object.assign(new Error('fleet emulator startup acceptance failed'), { code: 'fleet_startup_failed' });
  }
  const emulatorResults = starts.map((result) => result.value);
  const evidenceDirectory = resolve(process.env.AE_FLEET_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'fleet', 'evidence'));
  const keyDirectory = resolve(process.env.AE_FLEET_OBSERVER_KEY_DIR?.trim() || join(process.cwd(), 'data', 'fleet', 'observer-keys'));
  const executionStore = new FileTransactionalExecutionStore({
    path: resolve(process.env.AE_FLEET_STATE_FILE?.trim() || join(process.cwd(), 'data', 'fleet', 'execution-state.json')),
  });
  const devices = [];
  let browserPreflights = [];
  for (let index = 0; index < fleetConfig.devices.length; index += 1) {
    const entry = fleetConfig.devices[index];
    const emulator = emulatorResults[index];
    const device = new AdbAndroidDevice({
      deviceId: entry.deviceId,
      serial: entry.serial,
      adbPath: controllers[index].adbPath,
      avdSnapshotId: emulator.bootMode === 'snapshot' ? emulator.snapshotId : null,
    });
    await device.assertReady();
    const keyFile = await observerKey(join(keyDirectory, `${entry.deviceId}.key`));
    const observer = new ObserverProcessClient({
      observerId: `observer-${entry.deviceId}`,
      campaignId: 'campaign-demo-1',
      deviceId: entry.deviceId,
      serial: entry.serial,
      adbPath: controllers[index].adbPath,
      evidenceDirectory,
      observerKeyFile: keyFile,
      avdSnapshotId: emulator.bootMode === 'snapshot' ? emulator.snapshotId : null,
    });
    observers.push(observer);
    devices.push({ entry, emulator, device, observer });
  }
  const browserPreflightTimeoutMs = Number(process.env.AE_FLEET_BROWSER_PREFLIGHT_TIMEOUT_MS?.trim() || 90_000);
  const preflightResults = await runFleetBatches({ items: devices, batchSize: preflightBatchSize, operation: async ({ entry, device }) => {
    try {
      return { deviceId: entry.deviceId, ...await device.prepareBrowser({ destinationUrl: destinations.home, timeoutMs: browserPreflightTimeoutMs }) };
    } catch (error) {
      throw new Error(`browser preflight failed for ${entry.deviceId}: ${error instanceof Error ? error.message : 'unknown failure'}`);
    }
  } });
  const preflightReport = createFleetPreflightReport({ runId, fleetConfig, preflights: preflightResults });
  if (preflightReport.status === 'failed') {
    const reportPath = await saveReport(preflightReport);
    console.log(JSON.stringify({ ...preflightReport, reportPath }, null, 2));
    throw Object.assign(new Error('fleet browser preflight acceptance failed'), { code: 'fleet_preflight_failed' });
  }
  browserPreflights = preflightResults.map((result) => result.value);

  const first = devices[0];
  const runtime = createDemoRuntime({
    device: first.device,
    observer: first.observer,
    actionIndexStore: executionStore,
    consumptionStore: executionStore,
    destinations,
    networks,
    vpnExits,
  });
  runtime.gateway.assignDevice({
    deviceId: first.entry.deviceId,
    personaId: first.entry.personaId,
    personaSeed: `fleet-device:${first.entry.deviceId}`,
  });
  for (const item of devices.slice(1)) {
    const executor = new CapabilityVerifyingExecutor({
      device: item.device,
      consumptionStore: executionStore,
      isLocallyAdmissible: () => runtime.gateway.isDeviceActive(item.entry.deviceId),
    });
    runtime.gateway.registerDevice({
      device: item.device,
      executor,
      authority: runtime.authority,
      observer: item.observer,
      personaId: item.entry.personaId,
      personaSeed: `fleet-device:${item.entry.deviceId}`,
    });
  }

  const matrix = createCoverageMatrix({
    plan: coveragePlan,
    seed: process.env.AE_COVERAGE_SEED?.trim() || 'android-fleet-acceptance-01',
  });
  const assignments = assignCoverageMatrix({
    matrix,
    devices: fleetConfig.devices.map((device) => ({
      deviceId: device.deviceId,
      selectors: {
        deviceProfile: [device.deviceProfileId],
        persona: [device.personaId],
      },
    })),
    maxScenariosPerDevice: 1,
  });
  const scheduler = new SeededPersonaScheduler();
  const workers = new Map(fleetConfig.devices.map((entry) => [
    entry.deviceId,
    new GovernedBrowserScenarioWorker({
      gateway: runtime.gateway,
      personaProfiles,
      scheduler,
      planner,
      deviceProfileIds: coveragePlan.dimensions.deviceProfile.map((value) => value.id),
    }),
  ]));
  const dispatcher = new FleetDispatcher({ workers, runStore: executionStore });
  let operatorConsoleUrl = null;
  if (process.env.AE_FLEET_OPERATOR_CONSOLE?.trim().toLowerCase() === 'true') {
    const operatorPort = Number(process.env.AE_FLEET_OPERATOR_PORT?.trim() || 0);
    operatorConsole = createFleetOperatorConsole({ dispatcher, port: operatorPort });
    operatorConsoleUrl = (await operatorConsole.start()).url;
  }
  console.error(JSON.stringify({ fleetRunId: runId, durableStateFile: executionStore.path, operatorConsoleUrl }));
  const fleet = await dispatcher.run({ assignments, runId });
  const coverage = summarizeCoverage({
    matrix,
    outcomes: fleet.outcomes.map(({ scenarioId, status }) => ({ scenarioId, status })),
  });
  const report = {
    type: 'agentenvelope.mobileAndroidFleetAcceptance',
    version: 1,
    runId,
    executionMode: 'real-android-emulators-with-local-demo-governance',
    planner: plannerEnabled ? {
      requestedProvider: process.env.AE_AI_PROVIDER?.trim().toLowerCase() || 'local',
      requestedModelId: process.env.AE_LOCAL_AI_MODEL?.trim() || process.env.AE_AI_MODEL?.trim() || null,
      sharedAcrossDevices: true,
    } : null,
    hostCapacity,
    hostCapacityChecks,
    fleetConfig: fleetConfig.devices.map(({ deviceId, avdName, serial, readOnly, personaId, deviceProfileId }) => ({ deviceId, avdName, serial, readOnly, personaId, deviceProfileId })),
    emulators: devices.map(({ entry, emulator }) => ({
      deviceId: entry.deviceId,
      serial: entry.serial,
      avdName: emulator.avdName,
      bootMode: emulator.bootMode,
      snapshotId: emulator.snapshotId ?? null,
      health: emulator.health,
    })),
    browserPreflights,
    matrixId: matrix.matrixId,
    selectedPersonas: matrix.dimensionValues.persona,
    fleet,
    coverage: {
      statusCounts: coverage.statusCounts,
      completionRatio: coverage.completionRatio,
    },
    operatorInterventions: operatorConsole?.getEvents() ?? [],
    localWitness: runtime.governance.getWitnessStatus(),
  };
  const reportPath = await saveReport(report);
  console.log(JSON.stringify({ ...report, reportPath }, null, 2));
  if (fleet.status === 'recovery_required') process.exitCode = 2;
  else if (fleet.outcomeCounts.passed !== assignments.assignedScenarioCount) process.exitCode = 1;
} catch (error) {
  if (['fleet_host_capacity_denied', 'fleet_startup_failed', 'fleet_preflight_failed'].includes(error?.code)) {
    console.error(JSON.stringify({ error: error.code, runId }));
    process.exitCode = 1;
  } else {
    throw error;
  }
} finally {
  await operatorConsole?.close();
  await Promise.allSettled(observers.map((observer) => observer.close()));
  if (startupAttempted && !keepEmulators) await Promise.allSettled(controllers.map((controller) => controller.stop()));
}
