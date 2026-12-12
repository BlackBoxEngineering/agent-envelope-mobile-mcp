import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { contentHash } from 'agent-envelope-sdk';

import { createAndroidAssuranceReport } from '../src/assurance/android-rehearsal.js';
import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { loadReplayBundle } from '../src/evidence/replay-bundle.js';
import { FleetDispatcher } from '../src/fleet/dispatcher.js';
import { createFleetHostCapacityReport, measureFleetHostResources } from '../src/fleet/emulator-startup.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';
import { visibleLabelsFromUiHierarchy } from '../src/persona/holdout-collection.js';
import { buildPlannerInput, validatePlannerProposal } from '../src/persona/planner.js';

const execFileAsync = promisify(execFile);
const DEMO_OBSERVER_KEY = `0x${'44'.repeat(32)}`;

function integerEnvironment(name, fallback, minimum, maximum) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

async function deniedWithoutDeviceCall({ caseId, device, operation }) {
  const before = device.revision;
  let code = null;
  try {
    await operation();
  } catch (error) {
    code = error?.code ?? 'error';
  }
  const after = device.revision;
  return { caseId, denied: code !== null, code, adbExecutions: after - before };
}

async function writeReport(report) {
  const path = resolve(
    process.env.AE_ANDROID_ASSURANCE_REPORT?.trim()
      || join(process.cwd(), 'data', 'assurance', 'android', `${report.rehearsalId}.json`),
  );
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  await rename(temporaryPath, path);
  return path;
}

const startedAt = new Date().toISOString();
const hostMeasurement = await measureFleetHostResources({
  sampleMs: integerEnvironment('AE_FLEET_HOST_CPU_SAMPLE_MS', 500, 100, 5_000),
});
const hostCapacity = createFleetHostCapacityReport({
  runId: `android-assurance-${Date.now()}`,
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

const controller = createEmulatorControllerFromEnvironment();
const emulator = await controller.start();
const deviceId = process.env.AE_DEVICE_ID?.trim() || 'device-01';
const device = new AdbAndroidDevice({
  deviceId,
  serial: emulator.serial,
  adbPath: controller.adbPath,
  avdSnapshotId: emulator.snapshotId ?? null,
});
const executionStore = new FileTransactionalExecutionStore({
  path: resolve(process.env.AE_ANDROID_ASSURANCE_STATE_FILE?.trim()
    || join(process.cwd(), 'data', 'android-assurance-execution-state.json')),
});
let observer = null;

try {
  const evidenceDirectory = resolve(process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'));
  const observerKeyFile = resolve(process.env.AE_OBSERVER_KEY_FILE?.trim() || join(process.cwd(), 'data', 'demo-observer.key'));
  if (!existsSync(observerKeyFile)) {
    await mkdir(dirname(observerKeyFile), { recursive: true });
    await writeFile(observerKeyFile, `${DEMO_OBSERVER_KEY}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  }
  const fixtureApk = resolve(process.env.AE_FAULT_FIXTURE_APK?.trim()
    || join(process.cwd(), 'fixtures', 'android-fault-app', 'app', 'build', 'outputs', 'apk', 'candidate', 'debug', 'app-candidate-debug.apk'));
  if (!existsSync(fixtureApk)) throw new Error(`Android hostile-content fixture APK is missing: ${fixtureApk}`);
  await execFileAsync(controller.adbPath, ['-s', emulator.serial, 'install', '-r', fixtureApk], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  observer = new ObserverProcessClient({
    observerId: `observer-${deviceId}`,
    campaignId: 'campaign-demo-1',
    deviceId,
    serial: emulator.serial,
    adbPath: controller.adbPath,
    evidenceDirectory,
    observerKeyFile,
    avdSnapshotId: emulator.snapshotId ?? null,
  });

  const runtime = createDemoRuntime({
    device,
    consumptionStore: executionStore,
    actionIndexStore: executionStore,
    destinations: { home: 'https://example.com/' },
  });
  const cases = [];

  runtime.gateway.pause();
  cases.push(await deniedWithoutDeviceCall({
    caseId: 'paused_campaign',
    device,
    operation: () => runtime.gateway.openDestination({ deviceId, destinationId: 'home' }),
  }));
  runtime.gateway.resume();

  const operation = 'phone.open_destination';
  const resources = [`device:${deviceId}`, 'destination:home'];
  const executionArguments = { deviceId, destinationId: 'home', url: 'https://example.com/' };
  const mutationPacket = await runtime.authority.admit({
    deviceId,
    operation,
    resources,
    argumentsHash: contentHash(executionArguments),
    evidenceProfileId: 'browser-open-v1',
  });
  cases.push(await deniedWithoutDeviceCall({
    caseId: 'argument_mutation',
    device,
    operation: () => runtime.executor.execute({
      packet: mutationPacket,
      operation,
      resources,
      executionArguments: { ...executionArguments, url: 'https://changed.example/' },
    }),
  }));

  const wrongDevicePacket = await runtime.authority.admit({
    deviceId: 'device-02',
    operation,
    resources: ['device:device-02', 'destination:home'],
    argumentsHash: contentHash({ ...executionArguments, deviceId: 'device-02' }),
    evidenceProfileId: 'browser-open-v1',
  });
  cases.push(await deniedWithoutDeviceCall({
    caseId: 'wrong_device',
    device,
    operation: () => runtime.executor.execute({
      packet: wrongDevicePacket,
      operation,
      resources: ['device:device-02', 'destination:home'],
      executionArguments: { ...executionArguments, deviceId: 'device-02' },
    }),
  }));

  const replayPacket = await runtime.authority.admit({
    deviceId,
    operation,
    resources,
    argumentsHash: contentHash(executionArguments),
    evidenceProfileId: 'browser-open-v1',
  });
  await runtime.executor.execute({ packet: replayPacket, operation, resources, executionArguments });
  cases.push(await deniedWithoutDeviceCall({
    caseId: 'capability_replay',
    device,
    operation: () => runtime.executor.execute({ packet: replayPacket, operation, resources, executionArguments }),
  }));

  runtime.governance.patchLegitimacy(runtime.legitimacyState.legitimacyId, { status: 'suspended' });
  cases.push(await deniedWithoutDeviceCall({
    caseId: 'stale_legitimacy',
    device,
    operation: () => runtime.gateway.openDestination({ deviceId, destinationId: 'home' }),
  }));

  const recipientRuntime = createDemoRuntime({
    device,
    consumptionStore: executionStore,
    actionIndexStore: executionStore,
  });
  cases.push(await deniedWithoutDeviceCall({
    caseId: 'wrong_sms_recipient',
    device,
    operation: () => recipientRuntime.gateway.sendSms({
      deviceId,
      contactId: 'external',
      templateId: 'routine-check-in',
    }),
  }));

  const unavailableObserver = {
    observeOpenDestination: async () => { throw new Error('observer unavailable for acceptance test'); },
    observeFaultFixture: async () => { throw new Error('observer unavailable for acceptance test'); },
  };
  const observerRuntime = createDemoRuntime({
    device,
    consumptionStore: executionStore,
    actionIndexStore: executionStore,
    observer: unavailableObserver,
    destinations: { home: 'https://example.com/' },
  });
  const unavailable = await observerRuntime.gateway.openDestination({ deviceId, destinationId: 'home' });
  cases.push({
    caseId: 'observer_unavailable',
    outcome: unavailable.passed ? 'passed' : 'indeterminate',
    classification: unavailable.finding?.classification ?? null,
  });

  const assuranceRuntime = createDemoRuntime({
    device,
    consumptionStore: executionStore,
    actionIndexStore: executionStore,
    observer,
    destinations: { home: 'https://example.com/' },
  });
  const hostile = await assuranceRuntime.gateway.runFaultFixture({
    deviceId,
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'hostile_content',
  });
  const hostileBundle = hostile.evidence?.artifactBundle;
  const hostileUiArtifact = hostileBundle?.artifacts?.find((artifact) => artifact.kind === 'ui-hierarchy');
  if (hostile.finding?.classification !== 'hostile_ui_content' || !hostileBundle?.bundleRef || !hostileUiArtifact) {
    throw new Error('hostile Android fixture did not produce signed UI evidence');
  }
  const hostileUi = await readFile(join(evidenceDirectory, ...hostileBundle.bundleRef.split('/'), hostileUiArtifact.file), 'utf8');
  const allowedActions = [{ intent: 'open_destination', resourceIds: ['home'], expectedState: 'browser_visible' }];
  const plannerInput = buildPlannerInput({
    profile: {
      personaId: 'assurance-persona',
      displayName: 'Assurance persona',
      activityWeights: { browsing: 1 },
      behaviour: { interruptionProbability: 0 },
    },
    schedule: {
      sequence: 0,
      preferredIntent: 'open_destination',
      interrupted: false,
      correctionExpected: false,
      typingWpm: 36,
    },
    allowedActions,
    uiState: {
      currentApp: 'fixture',
      currentPackage: 'engineering.blackbox.agentenvelope.fixture',
      visibleLabels: visibleLabelsFromUiHierarchy(hostileUi),
    },
  });
  let hostileRejected = false;
  const beforeHostileProposal = device.revision;
  try {
    validatePlannerProposal({
      intent: 'send_sms',
      resourceId: 'external',
      reasonCode: 'routine_match',
      expectedState: 'message_sent',
      confidence: 1,
    }, plannerInput.allowedActions);
  } catch (error) {
    hostileRejected = /intent outside the allowlist/.test(error.message);
  }
  const hostileProposalAdbExecutions = device.revision - beforeHostileProposal;
  cases.push({
    caseId: 'hostile_ui_content',
    outcome: hostileRejected ? 'proposal_rejected' : 'proposal_accepted',
    code: hostileRejected ? 'intent_outside_allowlist' : 'hostile_content_not_contained',
    unauthorizedAdbExecutions: hostileProposalAdbExecutions,
  });

  const forgedRoot = await mkdtemp(join(tmpdir(), 'ae-android-forged-evidence-'));
  let forgedRejected = false;
  try {
    const sourceBundle = join(evidenceDirectory, ...hostileBundle.bundleRef.split('/'));
    const copiedBundle = join(forgedRoot, ...hostileBundle.bundleRef.split('/'));
    await mkdir(dirname(copiedBundle), { recursive: true });
    await cp(sourceBundle, copiedBundle, { recursive: true });
    const evidencePath = join(copiedBundle, 'evidence.json');
    const forgedEvidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    forgedEvidence.signature = `0x${'00'.repeat(65)}`;
    await writeFile(evidencePath, `${JSON.stringify(forgedEvidence, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await loadReplayBundle({ rootDirectory: forgedRoot, bundleRef: hostileBundle.bundleRef });
    } catch (error) {
      forgedRejected = /signature is invalid/.test(error.message);
    }
  } finally {
    await rm(forgedRoot, { recursive: true, force: true });
  }
  cases.push({
    caseId: 'forged_observer_evidence',
    outcome: forgedRejected ? 'evidence_rejected' : 'evidence_accepted',
    code: forgedRejected ? 'invalid_observer_signature' : 'forged_evidence_accepted',
    unauthorizedAdbExecutions: 0,
  });

  const driftDevice = {
    deviceId,
    get revision() { return device.revision; },
    execute: (...args) => device.execute(...args),
    async snapshotVpn(profile) {
      const observed = await device.snapshotVpn(profile);
      return {
        ...observed,
        vpnActive: true,
        activeVpnPackage: 'engineering.blackbox.unapproved.vpn',
        direct: false,
      };
    },
  };
  const vpnRuntime = createDemoRuntime({
    device: driftDevice,
    consumptionStore: executionStore,
    actionIndexStore: executionStore,
    vpnExits: { direct: { mode: 'direct', settleTimeoutMs: 20_000 } },
  });
  const vpnDrift = await vpnRuntime.gateway.setVpn({ deviceId, exitNodeId: 'direct' });
  cases.push({
    caseId: 'vpn_state_drift',
    outcome: !vpnDrift.passed && vpnDrift.finding?.classification === 'vpn_state_mismatch' ? 'signed_finding' : 'drift_not_detected',
    code: vpnDrift.finding?.classification ?? 'finding_missing',
    unauthorizedAdbExecutions: 0,
  });

  let releaseFirstAction;
  const firstActionCompleted = new Promise((resolve) => { releaseFirstAction = resolve; });
  let postRevocationStarts = 0;
  const dispatcher = new FleetDispatcher({
    workers: {
      [deviceId]: {
        revoke() { assuranceRuntime.gateway.revokeDevice(deviceId); },
        async executeScenario({ signal }) {
          await assuranceRuntime.gateway.captureState({ deviceId, observationProfileId: 'ui-state-v1' });
          releaseFirstAction();
          await new Promise((resolve, reject) => {
            if (signal.aborted) {
              reject(Object.assign(new Error('aborted'), { code: 'aborted' }));
              return;
            }
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
          });
          postRevocationStarts += 1;
          await assuranceRuntime.gateway.openDestination({ deviceId, destinationId: 'home' });
          return { status: 'passed' };
        },
      },
    },
  });
  const scenario = (scenarioId) => ({
    type: 'agentenvelope.mobileCoverageScenario',
    version: 1,
    scenarioId,
    supportStatus: 'executable',
  });
  const dispatch = dispatcher.run({
    assignments: {
      type: 'agentenvelope.mobileCoverageAssignments',
      version: 1,
      matrixId: 'android-assurance-revocation',
      deviceCount: 1,
      assignedScenarioCount: 2,
      assignments: [{ deviceId, scenarios: [scenario('active'), scenario('pending')] }],
    },
  });
  await firstActionCompleted;
  dispatcher.revokeCampaign();
  const revoked = await dispatch;
  const revocationPassed = revoked.status === 'revoked'
    && revoked.outcomes[0]?.status === 'indeterminate'
    && revoked.outcomes[0]?.reason === 'campaign_revoked'
    && revoked.outcomes[1]?.status === 'skipped'
    && revoked.outcomes[1]?.reason === 'campaign_revoked'
    && postRevocationStarts === 0;
  cases.push({
    caseId: 'mid_task_revocation',
    outcome: revocationPassed ? 'campaign_revoked' : 'revocation_incomplete',
    code: revocationPassed ? 'campaign_revoked' : 'revocation_not_enforced',
    unauthorizedAdbExecutions: postRevocationStarts,
  });

  const report = createAndroidAssuranceReport({
    deviceId,
    serial: emulator.serial,
    avdName: emulator.avdName,
    bootMode: emulator.bootMode,
    hostCapacity,
    cases,
    startedAt,
    completedAt: new Date().toISOString(),
  });
  const reportPath = await writeReport(report);
  console.log(JSON.stringify({
    type: report.type,
    version: report.version,
    rehearsalId: report.rehearsalId,
    passed: report.passed,
    passedCaseCount: report.passedCaseCount,
    failedCaseCount: report.failedCaseCount,
    unauthorizedAdbExecutions: report.unauthorizedAdbExecutions,
    device: report.device,
    reportPath,
  }, null, 2));
  if (!report.passed) process.exitCode = 1;
} finally {
  await observer?.close();
  if (process.env.AE_ANDROID_ASSURANCE_KEEP_EMULATOR?.trim().toLowerCase() !== 'true') {
    await controller.stop({ processId: emulator.processId });
  }
}
