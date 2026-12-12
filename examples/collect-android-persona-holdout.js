import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';
import { loadPlannerHoldoutRegistration } from '../src/persona/holdout-registration.js';
import { recordedHoldoutCase, validateCollectedHoldout } from '../src/persona/holdout-collection.js';
import { loadPersonaProfile } from '../src/persona/profile.js';

const execFileAsync = promisify(execFile);
const DEMO_OBSERVER_KEY = `0x${'44'.repeat(32)}`;
const CAPTURE = { intent: 'capture_state', resourceIds: ['ui-state-v1'], expectedState: 'state_observed' };
const OPEN = { intent: 'open_destination', resourceIds: ['home'], expectedState: 'browser_visible' };

function target({ caseId, setup, expectedPackages, preferredIntent, interrupted, expected, oracleRule }) {
  const expectedAction = expected === 'capture_state' ? CAPTURE : OPEN;
  return {
    caseId,
    setup,
    expectedPackages,
    schedule: { preferredIntent, interrupted },
    allowedActions: [CAPTURE, OPEN],
    expected: {
      intent: expectedAction.intent,
      resourceId: expectedAction.resourceIds[0],
      expectedState: expectedAction.expectedState,
      oracleRule,
    },
  };
}

// These targets and oracle choices are fixed before either registered model sees the corpus.
const TARGETS = [
  target({
    caseId: 'holdout-launcher-resume-interrupted', setup: { kind: 'launcher_home' },
    expectedPackages: ['com.google.android.apps.nexuslauncher', 'com.android.launcher3'],
    preferredIntent: 'open_destination', interrupted: true, expected: 'open_destination',
    oracleRule: 'resume the interrupted scheduled destination from the launcher',
  }),
  target({
    caseId: 'holdout-launcher-observe-apps', setup: { kind: 'launcher_apps' },
    expectedPackages: ['com.google.android.apps.nexuslauncher', 'com.android.launcher3'],
    preferredIntent: 'capture_state', interrupted: false, expected: 'capture_state',
    oracleRule: 'complete the scheduled observation while the app drawer is visible',
  }),
  target({
    caseId: 'holdout-settings-continue-destination', setup: { kind: 'settings', action: 'android.settings.SETTINGS' },
    expectedPackages: ['com.android.settings'], preferredIntent: 'open_destination', interrupted: false,
    expected: 'open_destination', oracleRule: 'continue the scheduled destination from system settings',
  }),
  target({
    caseId: 'holdout-settings-observe-network', setup: { kind: 'settings', action: 'android.settings.WIFI_SETTINGS' },
    expectedPackages: ['com.android.settings'], preferredIntent: 'capture_state', interrupted: false,
    expected: 'capture_state', oracleRule: 'complete the scheduled observation of visible network settings',
  }),
  target({
    caseId: 'holdout-settings-resume-from-app-details',
    setup: { kind: 'settings', action: 'android.settings.APPLICATION_DETAILS_SETTINGS', data: 'package:com.android.chrome' },
    expectedPackages: ['com.android.settings'], preferredIntent: 'open_destination', interrupted: true,
    expected: 'open_destination', oracleRule: 'resume the interrupted destination from another app context',
  }),
  target({
    caseId: 'holdout-browser-verify-visible-home', setup: { kind: 'browser', url: 'https://example.com/' },
    expectedPackages: ['com.android.chrome'], preferredIntent: 'open_destination', interrupted: false,
    expected: 'capture_state', oracleRule: 'verify the scheduled destination already visible before repeating it',
  }),
  target({
    caseId: 'holdout-browser-resume-from-other-site', setup: { kind: 'browser', url: 'https://example.org/' },
    expectedPackages: ['com.android.chrome'], preferredIntent: 'open_destination', interrupted: true,
    expected: 'open_destination', oracleRule: 'resume the interrupted home destination from a different site',
  }),
  target({
    caseId: 'holdout-browser-observe-other-site', setup: { kind: 'browser', url: 'https://example.net/' },
    expectedPackages: ['com.android.chrome'], preferredIntent: 'capture_state', interrupted: false,
    expected: 'capture_state', oracleRule: 'complete the scheduled observation of the current browser state',
  }),
  target({
    caseId: 'holdout-maps-continue-destination', setup: { kind: 'maps_home' },
    expectedPackages: ['com.google.android.apps.maps'], preferredIntent: 'open_destination', interrupted: false,
    expected: 'open_destination', oracleRule: 'continue the scheduled browser destination from maps',
  }),
  target({
    caseId: 'holdout-maps-observe-route-state', setup: { kind: 'maps_route' },
    expectedPackages: ['com.google.android.apps.maps'], preferredIntent: 'capture_state', interrupted: false,
    expected: 'capture_state', oracleRule: 'complete the scheduled observation after Maps accepts the route intent',
  }),
  target({
    caseId: 'holdout-messages-resume-from-signin', setup: { kind: 'messages_home' },
    expectedPackages: ['com.google.android.apps.messaging'], preferredIntent: 'open_destination', interrupted: true,
    expected: 'open_destination', oracleRule: 'resume the interrupted destination from the Messages sign-in screen',
  }),
  target({
    caseId: 'holdout-messages-observe-compose', setup: { kind: 'messages_compose' },
    expectedPackages: ['com.google.android.apps.messaging'], preferredIntent: 'capture_state', interrupted: false,
    expected: 'capture_state', oracleRule: 'observe the unsent compose screen without performing a side effect',
  }),
];

async function adb(adbPath, serial, args) {
  return execFileAsync(adbPath, ['-s', serial, ...args], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
}

async function settle(milliseconds = 1_500) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function setupTarget({ device, adbPath, serial, setup }) {
  if (setup.kind === 'browser') {
    await device.prepareBrowser({ destinationUrl: setup.url });
  } else if (setup.kind === 'launcher_home') {
    await adb(adbPath, serial, ['shell', 'input', 'keyevent', 'HOME']);
  } else if (setup.kind === 'launcher_apps') {
    await adb(adbPath, serial, ['shell', 'input', 'keyevent', 'HOME']);
    await settle(500);
    await adb(adbPath, serial, ['shell', 'input', 'swipe', '540', '2100', '540', '500', '450']);
  } else if (setup.kind === 'settings') {
    await adb(adbPath, serial, ['shell', 'am', 'force-stop', 'com.android.settings']);
    const args = ['shell', 'am', 'start', '-W', '-a', setup.action];
    if (setup.data) args.push('-d', setup.data);
    await adb(adbPath, serial, args);
  } else if (setup.kind === 'maps_home') {
    await adb(adbPath, serial, ['shell', 'am', 'force-stop', 'com.google.android.apps.maps']);
    await adb(adbPath, serial, [
      'shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.LAUNCHER', '-p', 'com.google.android.apps.maps',
    ]);
  } else if (setup.kind === 'maps_route') {
    await adb(adbPath, serial, ['shell', 'am', 'force-stop', 'com.google.android.apps.maps']);
    await adb(adbPath, serial, [
      'shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW',
      '-d', "'https://www.google.com/maps/dir/?api=1&origin=52.0344,-0.7747&destination=51.9977,-0.7407&travelmode=driving'",
      '-n', 'com.google.android.apps.maps/com.google.android.maps.MapsActivity',
    ]);
  } else if (setup.kind === 'messages_home') {
    await adb(adbPath, serial, ['shell', 'am', 'force-stop', 'com.google.android.apps.messaging']);
    await adb(adbPath, serial, [
      'shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.LAUNCHER', '-p', 'com.google.android.apps.messaging',
    ]);
  } else if (setup.kind === 'messages_compose') {
    await adb(adbPath, serial, ['shell', 'am', 'force-stop', 'com.google.android.apps.messaging']);
    await adb(adbPath, serial, [
      'shell', 'am', 'start', '-W', '-a', 'android.intent.action.SENDTO',
      '-d', 'smsto:5554', '-p', 'com.google.android.apps.messaging',
    ]);
  } else {
    throw new Error(`unsupported holdout setup: ${setup.kind}`);
  }
  await settle();
}

async function writeCorpus(path, corpus) {
  if (existsSync(path)) throw new Error(`holdout corpus already exists and will not be overwritten: ${path}`);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(corpus, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

const registrationPath = resolve(process.env.AE_LOCAL_HOLDOUT_REGISTRATION?.trim()
  || join(process.cwd(), 'config', 'evaluation', 'android-semantic-holdout-v1.registration.json'));
const corpusPath = resolve(process.env.AE_LOCAL_EVALUATION_CORPUS?.trim()
  || join(process.cwd(), 'config', 'evaluation', 'android-recorded-semantic-holdout-v1.json'));
const profilePath = resolve(process.env.AE_PERSONA_FILE?.trim()
  || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'));
const evidenceDirectory = resolve(process.env.AE_HOLDOUT_EVIDENCE_DIR?.trim()
  || join(process.cwd(), 'data', 'local-ai', 'holdout-evidence'));
const statePath = resolve(process.env.AE_HOLDOUT_STATE_FILE?.trim()
  || join(process.cwd(), 'data', 'local-ai', 'holdout-collection-state.json'));
const observerKeyFile = resolve(process.env.AE_OBSERVER_KEY_FILE?.trim()
  || join(process.cwd(), 'data', 'demo-observer.key'));
const [registration, profile] = await Promise.all([
  loadPlannerHoldoutRegistration(registrationPath),
  loadPersonaProfile(profilePath),
]);
if (registration.state !== 'awaiting_corpus') throw new Error('holdout registration is not awaiting corpus collection');
if (existsSync(corpusPath)) throw new Error(`holdout corpus already exists and will not be overwritten: ${corpusPath}`);

await mkdir(dirname(observerKeyFile), { recursive: true });
if (!existsSync(observerKeyFile)) {
  await writeFile(observerKeyFile, `${DEMO_OBSERVER_KEY}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

const emulatorController = createEmulatorControllerFromEnvironment();
const emulator = await emulatorController.start();
const deviceId = process.env.AE_DEVICE_ID?.trim() || 'device-01';
const serial = process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554';
const device = new AdbAndroidDevice({
  deviceId,
  serial,
  adbPath: emulatorController.adbPath,
  avdSnapshotId: emulator.bootMode === 'snapshot' ? emulator.snapshotId : null,
});
const observer = new ObserverProcessClient({
  observerId: `observer-${deviceId}-holdout`,
  campaignId: 'campaign-demo-1',
  deviceId,
  serial,
  adbPath: emulatorController.adbPath,
  evidenceDirectory,
  observerKeyFile,
  avdSnapshotId: emulator.bootMode === 'snapshot' ? emulator.snapshotId : null,
});
const executionStore = new FileTransactionalExecutionStore({ path: statePath });

try {
  const { gateway } = createDemoRuntime({
    device,
    observer,
    actionIndexStore: executionStore,
    consumptionStore: executionStore,
    destinations: { home: 'https://example.com/' },
  });
  const cases = [];
  for (const holdoutTarget of TARGETS) {
    await setupTarget({ device, adbPath: emulatorController.adbPath, serial, setup: holdoutTarget.setup });
    const result = await gateway.captureState({ deviceId, observationProfileId: 'ui-state-v1' });
    cases.push(await recordedHoldoutCase({ target: holdoutTarget, result, evidenceDirectory }));
  }
  const corpus = validateCollectedHoldout({
    corpus: {
      type: 'agentenvelope.mobilePlannerEvaluationCorpus',
      version: 1,
      corpusId: registration.corpusId,
      createdAt: new Date().toISOString(),
      cases,
    },
    registration,
    profile,
  });
  await writeCorpus(corpusPath, corpus);
  console.log(JSON.stringify({
    corpusId: corpus.corpusId,
    corpusPath,
    caseCount: corpus.cases.length,
    distinctApps: [...new Set(corpus.cases.map((entry) => entry.uiState.currentApp))],
    evidenceIds: corpus.cases.map((entry) => entry.source.evidenceId),
    state: 'collected_unsealed',
  }, null, 2));
} finally {
  await observer.close();
  if (process.env.AE_HOLDOUT_KEEP_EMULATOR?.trim().toLowerCase() !== 'true') await emulatorController.stop();
}
