import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ActionAuthority } from './action-authority.js';
import { AdbAndroidDevice } from './device/adb-android.js';
import { CapabilityVerifyingExecutor } from './device/capability-executor.js';
import { SimulatedAndroidDevice } from './device/simulated-android.js';
import { FileEvidenceStore } from './evidence/file-store.js';
import { FileTransactionalExecutionStore } from './execution/transactional-store.js';
import { MobileMcpGateway } from './gateway.js';
import { AgentEnvelopeMcpGovernanceClient } from './governance/mcp-client.js';
import { IndependentObserver } from './observer.js';
import { ObserverProcessClient } from './observer-process-client.js';
import { createPersonaPlannerFromEnvironment } from './persona/config.js';
import { loadPersonaProfile } from './persona/profile.js';
import { PersonaRuntime } from './persona/runtime.js';

async function readJson(path, label) {
  if (!path?.trim()) throw new Error(`${label} path is required`);
  return JSON.parse(await readFile(path, 'utf8'));
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function resolveAdbPath() {
  if (process.env.AE_ADB_PATH?.trim()) return process.env.AE_ADB_PATH.trim();
  const sdkRoot = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
  const candidates = [
    sdkRoot ? join(sdkRoot, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : null,
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? 'adb';
}

function configuredObserver({ campaignId, deviceId, device, evidenceStore }) {
  const mode = process.env.AE_OBSERVER_MODE?.trim().toLowerCase() || 'local';
  if (mode === 'local') {
    return new IndependentObserver({
      observerId: `observer-${deviceId}`,
      seedHex: requiredEnv('AE_OBSERVER_KEY'),
      evidenceStore,
    });
  }
  if (mode !== 'process') throw new Error(`unsupported AE_OBSERVER_MODE: ${mode}`);
  if (!(device instanceof AdbAndroidDevice)) throw new Error('observer process mode currently requires the Android adapter');
  return new ObserverProcessClient({
    observerId: `observer-${deviceId}`,
    campaignId,
    deviceId,
    serial: device.serial,
    adbPath: resolveAdbPath(),
    evidenceDirectory: resolve(process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence')),
    observerKeyFile: resolve(requiredEnv('AE_OBSERVER_KEY_FILE')),
    avdSnapshotId: process.env.AE_AVD_SNAPSHOT_ID?.trim() || null,
  });
}

async function configuredDevice(deviceId) {
  const adapter = process.env.AE_DEVICE_ADAPTER?.trim().toLowerCase() || 'android';
  if (adapter === 'simulated') return new SimulatedAndroidDevice({ deviceId });
  if (adapter !== 'android') throw new Error(`unsupported AE_DEVICE_ADAPTER: ${adapter}`);
  const device = new AdbAndroidDevice({
    deviceId,
    serial: requiredEnv('AE_ANDROID_SERIAL'),
    adbPath: resolveAdbPath(),
    avdSnapshotId: process.env.AE_AVD_SNAPSHOT_ID?.trim() || null,
  });
  await device.assertReady();
  return device;
}

export async function createHostedRuntimeFromEnvironment() {
  const delegateHandoff = await readJson(requiredEnv('AE_DELEGATE_FILE'), 'delegate');
  const destinations = await readJson(requiredEnv('AE_DESTINATIONS_FILE'), 'destinations');
  const routes = await readJson(
    process.env.AE_ROUTES_FILE?.trim() || join(process.cwd(), 'config', 'routes.example.json'),
    'routes',
  );
  const networks = await readJson(
    process.env.AE_NETWORKS_FILE?.trim() || join(process.cwd(), 'config', 'networks.example.json'),
    'networks',
  );
  const vpnExits = await readJson(
    process.env.AE_VPN_EXITS_FILE?.trim() || join(process.cwd(), 'config', 'vpn-exits.example.json'),
    'VPN exits',
  );
  const smsContacts = await readJson(
    process.env.AE_SMS_CONTACTS_FILE?.trim() || join(process.cwd(), 'config', 'sms-contacts.example.json'),
    'SMS contacts',
  );
  const smsTemplates = await readJson(
    process.env.AE_SMS_TEMPLATES_FILE?.trim() || join(process.cwd(), 'config', 'sms-templates.example.json'),
    'SMS templates',
  );
  const personaProfile = await loadPersonaProfile(
    process.env.AE_PERSONA_FILE?.trim() || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'),
  );
  const { domainSummary, ...delegate } = delegateHandoff;
  if (!domainSummary) throw new Error('delegate handoff must include domainSummary metadata');
  const campaignId = requiredEnv('AE_CAMPAIGN_ID');
  const deviceId = requiredEnv('AE_DEVICE_ID');
  const apiKey = requiredEnv('AE_API_KEY');
  const mcpServerUrl = process.env.AE_MCP_SERVER_URL?.trim();
  const governance = mcpServerUrl
    ? await AgentEnvelopeMcpGovernanceClient.createRemote({ serverUrl: mcpServerUrl, apiKey })
    : await AgentEnvelopeMcpGovernanceClient.createEmbedded();
  const executionStore = new FileTransactionalExecutionStore({
    path: process.env.AE_EXECUTION_STATE_FILE?.trim() || join(process.cwd(), 'data', 'execution-state.json'),
  });
  const authority = new ActionAuthority({
    campaignId,
    ownerUserId: requiredEnv('AE_OWNER_USER_ID'),
    delegate,
    domain: domainSummary,
    botKeyHex: requiredEnv('AE_BOT_KEY'),
    mintMaterialHex: requiredEnv('AE_MINT_MATERIAL'),
    governance,
    actionIndexStore: executionStore,
  });
  const device = await configuredDevice(deviceId);
  const gateway = new MobileMcpGateway({ campaignId, destinations, routes, networks, vpnExits, smsContacts, smsTemplates });
  const executor = new CapabilityVerifyingExecutor({
    device,
    consumptionStore: executionStore,
    isLocallyAdmissible: () => gateway.isDeviceActive(deviceId),
  });
  const evidenceStore = new FileEvidenceStore({
    rootDirectory: process.env.AE_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'evidence'),
  });
  const observer = configuredObserver({ campaignId, deviceId, device, evidenceStore });
  const personaSeed = requiredEnv('AE_PERSONA_SEED');
  gateway.registerDevice({
    device,
    executor,
    authority,
    observer,
    personaId: personaProfile.personaId,
    personaSeed,
  });
  const planner = createPersonaPlannerFromEnvironment();
  const persona = new PersonaRuntime({
    gateway,
    planner,
    destinationIds: Object.keys(destinations),
    stateStore: executionStore,
  });
  return { gateway, governance, authority, device, executor, observer, persona, personaProfile, planner, executionStore };
}
