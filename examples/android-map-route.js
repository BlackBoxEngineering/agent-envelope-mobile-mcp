import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { ObserverProcessClient } from '../src/observer-process-client.js';

const DEMO_OBSERVER_KEY = `0x${'44'.repeat(32)}`;

const routesPath = resolve(process.env.AE_ROUTES_FILE?.trim() || join(process.cwd(), 'config', 'routes.example.json'));
const routes = JSON.parse(await readFile(routesPath, 'utf8'));
const routeId = process.env.AE_ROUTE_ID?.trim() || 'mk-central-to-bletchley-park';
const route = routes[routeId];
if (!route) throw new Error(`AE_ROUTE_ID is not present in ${routesPath}`);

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
  path: resolve(process.env.AE_MAP_ROUTE_STATE_FILE?.trim() || join(process.cwd(), 'data', 'android-map-route-execution-state.json')),
});

try {
  await device.setEmulatedLocation(route.origin);
  const { gateway, governance } = createDemoRuntime({
    device,
    observer,
    actionIndexStore: executionStore,
    consumptionStore: executionStore,
    routes,
  });
  let locationError = null;
  const locationTimer = setInterval(() => {
    device.setEmulatedLocation(route.origin).catch((error) => { locationError = error; });
  }, 1_000);
  let result;
  try {
    result = await gateway.useMapRoute({ deviceId, routeId });
  } finally {
    clearInterval(locationTimer);
  }
  if (locationError) throw locationError;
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
  await device.clearEmulatedLocation().catch(() => {});
  await observer.close();
  if (process.env.AE_MAP_ROUTE_KEEP_EMULATOR?.trim().toLowerCase() !== 'true') await controller.stop();
}
