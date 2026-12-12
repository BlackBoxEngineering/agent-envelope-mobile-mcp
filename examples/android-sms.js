import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';

const DEMO_OBSERVER_KEY = `0x${'44'.repeat(32)}`;

async function loadConfig(environmentName, fallback) {
  const path = resolve(process.env[environmentName]?.trim() || join(process.cwd(), 'config', fallback));
  return { path, value: JSON.parse(await readFile(path, 'utf8')) };
}

const contacts = await loadConfig('AE_SMS_CONTACTS_FILE', 'sms-contacts.example.json');
const templates = await loadConfig('AE_SMS_TEMPLATES_FILE', 'sms-templates.example.json');
const contactId = process.env.AE_SMS_CONTACT_ID?.trim() || 'emulator-self';
const templateId = process.env.AE_SMS_TEMPLATE_ID?.trim() || 'routine-check-in';
if (!contacts.value[contactId]) throw new Error(`AE_SMS_CONTACT_ID is not present in ${contacts.path}`);
if (!templates.value[templateId]) throw new Error(`AE_SMS_TEMPLATE_ID is not present in ${templates.path}`);

const controller = createEmulatorControllerFromEnvironment();
const emulator = await controller.start();
const deviceId = process.env.AE_DEVICE_ID?.trim() || 'device-01';
const serial = process.env.AE_ANDROID_SERIAL?.trim() || 'emulator-5554';
const evidenceDirectory = resolve(process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'));
const observerKeyFile = resolve(process.env.AE_OBSERVER_KEY_FILE?.trim() || join(process.cwd(), 'data', 'demo-observer.key'));
if (!existsSync(observerKeyFile)) {
  await mkdir(dirname(observerKeyFile), { recursive: true });
  await writeFile(observerKeyFile, `${DEMO_OBSERVER_KEY}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}
const avdSnapshotId = emulator.bootMode === 'snapshot' ? emulator.snapshotId : null;
const device = new AdbAndroidDevice({ deviceId, serial, adbPath: controller.adbPath, avdSnapshotId });
const observer = new ObserverProcessClient({
  observerId: `observer-${deviceId}`,
  campaignId: 'campaign-demo-1',
  deviceId,
  serial,
  adbPath: controller.adbPath,
  evidenceDirectory,
  observerKeyFile,
  avdSnapshotId,
});
const executionStore = new FileTransactionalExecutionStore({
  path: resolve(process.env.AE_SMS_STATE_FILE?.trim() || join(process.cwd(), 'data', 'android-sms-execution-state.json')),
});

try {
  const { gateway, governance } = createDemoRuntime({
    device,
    observer,
    actionIndexStore: executionStore,
    consumptionStore: executionStore,
    smsContacts: contacts.value,
    smsTemplates: templates.value,
  });
  const result = await gateway.sendSms({ deviceId, contactId, templateId });
  console.log(JSON.stringify({
    passed: result.passed,
    recordId: result.recordId,
    evidenceId: result.evidence?.evidenceId ?? null,
    artifactBundleRef: result.evidence?.artifactBundle?.bundleRef ?? null,
    state: result.state,
    finding: result.finding,
    witness: governance.getWitnessStatus(),
    emulator: { avdName: emulator.avdName, bootMode: emulator.bootMode },
  }, null, 2));
  if (!result.passed) process.exitCode = 1;
} finally {
  await observer.close();
  if (process.env.AE_SMS_KEEP_EMULATOR?.trim().toLowerCase() !== 'true') await controller.stop();
}
