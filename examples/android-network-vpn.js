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

const networks = await loadConfig('AE_NETWORKS_FILE', 'networks.example.json');
const vpnExits = await loadConfig('AE_VPN_EXITS_FILE', 'vpn-exits.example.json');
const networkId = process.env.AE_NETWORK_ID?.trim() || 'wifi-nominal';
const exitNodeId = process.env.AE_VPN_EXIT_ID?.trim() || 'direct';
if (!networks.value[networkId]) throw new Error(`AE_NETWORK_ID is not present in ${networks.path}`);
if (!vpnExits.value[exitNodeId]) throw new Error(`AE_VPN_EXIT_ID is not present in ${vpnExits.path}`);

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
  path: resolve(process.env.AE_NETWORK_VPN_STATE_FILE?.trim() || join(process.cwd(), 'data', 'android-network-vpn-execution-state.json')),
});

try {
  const { gateway, governance } = createDemoRuntime({
    device,
    observer,
    actionIndexStore: executionStore,
    consumptionStore: executionStore,
    networks: networks.value,
    vpnExits: vpnExits.value,
  });
  const network = await gateway.connectNetwork({ deviceId, networkId });
  const vpn = await gateway.setVpn({ deviceId, exitNodeId });
  console.log(JSON.stringify({
    passed: network.passed && vpn.passed,
    network: {
      passed: network.passed,
      recordId: network.recordId,
      evidenceId: network.evidence?.evidenceId ?? null,
      artifactBundleRef: network.evidence?.artifactBundle?.bundleRef ?? null,
      state: network.state,
      finding: network.finding,
    },
    vpn: {
      passed: vpn.passed,
      recordId: vpn.recordId,
      evidenceId: vpn.evidence?.evidenceId ?? null,
      artifactBundleRef: vpn.evidence?.artifactBundle?.bundleRef ?? null,
      state: vpn.state,
      finding: vpn.finding,
    },
    witness: governance.getWitnessStatus(),
    emulator: { avdName: emulator.avdName, bootMode: emulator.bootMode },
  }, null, 2));
  if (!network.passed || !vpn.passed) process.exitCode = 1;
} finally {
  await observer.close();
  if (process.env.AE_NETWORK_VPN_KEEP_EMULATOR?.trim().toLowerCase() !== 'true') await controller.stop();
}
