import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { validateEmulatorFleetConfig } from '../fleet/emulator-fleet-config.js';

const executeFile = promisify(execFile);
const REQUIRED_GOVERNANCE_ENVIRONMENT = [
  'AE_API_KEY',
  'AE_OWNER_USER_ID',
  'AE_CAMPAIGN_ID',
  'AE_DEVICE_ID',
  'AE_DELEGATE_FILE',
  'AE_DESTINATIONS_FILE',
  'AE_BOT_KEY',
  'AE_MINT_MATERIAL',
  'AE_PERSONA_SEED',
];
const SECRET_ENVIRONMENT = ['AE_API_KEY', 'AE_BOT_KEY', 'AE_MINT_MATERIAL', 'OPENAI_API_KEY'];

function result(id, status, blocking, reason, details = undefined) {
  return { id, status, blocking, reason, ...(details ? { details } : {}) };
}

function configuredPath(value, fallback, cwd) {
  return resolve(cwd, value?.trim() || fallback);
}

function androidToolPaths(env, platform) {
  const sdkRoot = env.ANDROID_HOME?.trim()
    || env.ANDROID_SDK_ROOT?.trim()
    || (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Android', 'Sdk') : null);
  const executable = platform === 'win32' ? '.exe' : '';
  return {
    adb: env.AE_ADB_PATH?.trim() || (sdkRoot ? join(sdkRoot, 'platform-tools', `adb${executable}`) : 'adb'),
    emulator: env.AE_EMULATOR_PATH?.trim() || (sdkRoot ? join(sdkRoot, 'emulator', `emulator${executable}`) : 'emulator'),
  };
}

async function readJson(path, read) {
  return JSON.parse((await read(path, 'utf8')).replace(/^\uFEFF/u, ''));
}

function validDelegate(delegate) {
  return delegate?.type === 'agentenvelope.mintDelegate'
    && delegate.version === 1
    && typeof delegate.delegateId === 'string'
    && delegate.delegateId.length > 0
    && typeof delegate.issuerSignature === 'string'
    && delegate.domainSummary?.domainInfo?.type === 'agentenvelope.domainInfo';
}

function validDestinations(destinations) {
  return destinations
    && !Array.isArray(destinations)
    && Object.keys(destinations).length > 0
    && Object.entries(destinations).every(([id, url]) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id)
      && typeof url === 'string'
      && /^https:\/\//.test(url));
}

async function fileDigest(path, read) {
  return createHash('sha256').update(await read(path)).digest('hex');
}

async function artifactCheck({ env, cwd, read }) {
  const manifestPath = configuredPath(
    env.AE_LOCAL_ARTIFACT_MANIFEST,
    join('data', 'artifacts', 'mobile-mcp-local', 'manifest.json'),
    cwd,
  );
  try {
    const manifest = await readJson(manifestPath, read);
    if (manifest?.type !== 'agentenvelope.mobileLocalArtifactManifest'
      || manifest.version !== 1
      || manifest.distribution !== 'local-only'
      || manifest.publicRegistryPublication !== false
      || !Array.isArray(manifest.packages)
      || manifest.packages.length < 3) {
      return result('artifact.bundle', 'fail', true, 'artifact_manifest_invalid');
    }
    for (const entry of manifest.packages) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.tgz$/.test(entry?.file ?? '')
        || !Number.isSafeInteger(entry.bytes)
        || entry.bytes < 1
        || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? '')) {
        return result('artifact.bundle', 'fail', true, 'artifact_manifest_invalid');
      }
      const packagePath = resolve(dirname(manifestPath), entry.file);
      const packageStat = await stat(packagePath);
      if (packageStat.size !== entry.bytes || await fileDigest(packagePath, read) !== entry.sha256) {
        return result('artifact.bundle', 'fail', true, 'artifact_digest_mismatch');
      }
    }
    return result('artifact.bundle', 'pass', true, 'artifact_bundle_verified', { packageCount: manifest.packages.length });
  } catch {
    return result('artifact.bundle', 'fail', true, 'artifact_bundle_unavailable');
  }
}

async function localModelCheck({ env, fetchImpl, probeServices }) {
  const provider = env.AE_AI_PROVIDER?.trim().toLowerCase() || 'local';
  if (provider === 'deterministic') {
    return result('planner.provider', 'pass', true, 'deterministic_planner_configured');
  }
  if (provider === 'bedrock') {
    const missingKeys = ['AWS_REGION', 'BEDROCK_MODEL_ID'].filter((key) => !env[key]?.trim());
    return missingKeys.length
      ? result('planner.provider', 'fail', true, 'planner_configuration_incomplete', { missingKeys })
      : result('planner.provider', 'pass', true, 'bedrock_planner_configured');
  }
  if (provider !== 'local') return result('planner.provider', 'fail', true, 'planner_provider_unsupported');
  const modelId = env.AE_LOCAL_AI_MODEL?.trim() || env.AE_AI_MODEL?.trim();
  const endpointText = env.AE_LOCAL_AI_URL?.trim() || 'http://127.0.0.1:11434/v1/chat/completions';
  let endpoint;
  try {
    endpoint = new URL(endpointText);
  } catch {
    return result('planner.provider', 'fail', true, 'local_model_endpoint_invalid');
  }
  if (!modelId || !['127.0.0.1', 'localhost', '::1'].includes(endpoint.hostname) || endpoint.username || endpoint.password) {
    return result('planner.provider', 'fail', true, 'local_model_configuration_invalid');
  }
  if (!probeServices) return result('planner.provider', 'pass', true, 'local_model_static_configuration_valid', { modelId });
  try {
    const modelsUrl = new URL('/v1/models', endpoint);
    const response = await fetchImpl(modelsUrl, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return result('planner.provider', 'fail', true, 'local_model_unavailable');
    const body = await response.json();
    const modelIds = Array.isArray(body?.data) ? body.data.map((model) => model?.id).filter(Boolean) : [];
    return modelIds.includes(modelId)
      ? result('planner.provider', 'pass', true, 'local_model_available', { modelId })
      : result('planner.provider', 'fail', true, 'local_model_not_installed', { modelId });
  } catch {
    return result('planner.provider', 'fail', true, 'local_model_unavailable');
  }
}

export async function assessLocalSetup({
  env = process.env,
  cwd = process.cwd(),
  platform = process.platform,
  nodeVersion = process.versions.node,
  read = readFile,
  inspect = stat,
  execute = executeFile,
  fetchImpl = globalThis.fetch,
  probeServices = true,
  now = () => new Date(),
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');
  const checks = [];
  const nodeMajor = Number.parseInt(nodeVersion.split('.')[0], 10);
  checks.push(Number.isSafeInteger(nodeMajor) && nodeMajor >= 20
    ? result('runtime.node', 'pass', true, 'node_version_supported', { major: nodeMajor })
    : result('runtime.node', 'fail', true, 'node_version_unsupported'));

  const requiredGovernanceEnvironment = [
    ...REQUIRED_GOVERNANCE_ENVIRONMENT,
    ...(!env.AE_MCP_SERVER_URL?.trim() ? ['AE_API_BASE_URL'] : []),
  ];
  const missingKeys = requiredGovernanceEnvironment.filter((key) => !env[key]?.trim());
  checks.push(missingKeys.length
    ? result('governance.environment', 'fail', true, 'required_environment_missing', { missingKeys })
    : result('governance.environment', 'pass', true, 'required_environment_present'));

  try {
    const delegate = await readJson(configuredPath(env.AE_DELEGATE_FILE, '', cwd), read);
    checks.push(validDelegate(delegate)
      ? result('governance.delegate', 'pass', true, 'delegate_handoff_valid')
      : result('governance.delegate', 'fail', true, 'delegate_handoff_invalid'));
  } catch {
    checks.push(result('governance.delegate', 'fail', true, 'delegate_handoff_unavailable'));
  }

  try {
    const destinations = await readJson(configuredPath(env.AE_DESTINATIONS_FILE, '', cwd), read);
    checks.push(validDestinations(destinations)
      ? result('mobile.destinations', 'pass', true, 'destinations_valid', { destinationCount: Object.keys(destinations).length })
      : result('mobile.destinations', 'fail', true, 'destinations_invalid'));
  } catch {
    checks.push(result('mobile.destinations', 'fail', true, 'destinations_unavailable'));
  }

  const observerMode = env.AE_OBSERVER_MODE?.trim().toLowerCase() || 'process';
  if (observerMode !== 'process') {
    checks.push(result('observer.key', 'fail', true, 'observer_process_mode_required'));
  } else {
    try {
      const keyPath = configuredPath(env.AE_OBSERVER_KEY_FILE, join('data', 'observer.key'), cwd);
      const key = (await read(keyPath, 'utf8')).trim();
      const metadata = await inspect(keyPath);
      if (!/^(?:0x)?[a-fA-F0-9]{64}$/.test(key)) {
        checks.push(result('observer.key', 'fail', true, 'observer_key_invalid'));
      } else if (platform !== 'win32' && (metadata.mode & 0o077) !== 0) {
        checks.push(result('observer.key', 'fail', true, 'observer_key_permissions_too_broad'));
      } else {
        checks.push(result('observer.key', 'pass', true, 'observer_key_valid'));
      }
      if (platform === 'win32') {
        checks.push(result('observer.permissions', 'warning', false, 'windows_acl_manual_confirmation_required'));
      }
    } catch {
      checks.push(result('observer.key', 'fail', true, 'observer_key_unavailable'));
    }
  }

  let fleet = null;
  try {
    const fleetPath = configuredPath(env.AE_FLEET_CONFIG_FILE, join('config', 'fleet-emulators.example.json'), cwd);
    fleet = validateEmulatorFleetConfig(await readJson(fleetPath, read));
    checks.push(result('fleet.configuration', 'pass', true, 'fleet_configuration_valid', { deviceCount: fleet.devices.length }));
  } catch {
    checks.push(result('fleet.configuration', 'fail', true, 'fleet_configuration_invalid'));
  }

  const tools = androidToolPaths(env, platform);
  try {
    await execute(tools.adb, ['version'], { windowsHide: true, timeout: 5_000 });
    checks.push(result('android.adb', 'pass', true, 'adb_available'));
  } catch {
    checks.push(result('android.adb', 'fail', true, 'adb_unavailable'));
  }

  let avds = [];
  try {
    const response = await execute(tools.emulator, ['-list-avds'], { windowsHide: true, timeout: 10_000 });
    avds = response.stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
    checks.push(result('android.emulator', 'pass', true, 'emulator_tool_available', { installedAvdCount: avds.length }));
  } catch {
    checks.push(result('android.emulator', 'fail', true, 'emulator_tool_unavailable'));
  }

  if (fleet) {
    const missingAvdCount = fleet.devices.filter((device) => !avds.includes(device.avdName)).length;
    checks.push(missingAvdCount === 0
      ? result('android.avds', 'pass', true, 'fleet_avds_installed', { requiredAvdCount: fleet.devices.length })
      : result('android.avds', 'fail', true, 'fleet_avds_missing', { missingAvdCount }));
  }

  checks.push(await localModelCheck({ env, fetchImpl, probeServices }));
  checks.push(await artifactCheck({ env, cwd, read }));

  const failedBlockingChecks = checks.filter((check) => check.blocking && check.status === 'fail').length;
  const report = {
    type: 'agentenvelope.mobileLocalSetupReadiness',
    version: 1,
    assessedAt: now().toISOString(),
    ready: failedBlockingChecks === 0,
    serviceProbesEnabled: probeServices,
    summary: {
      passed: checks.filter((check) => check.status === 'pass').length,
      failed: checks.filter((check) => check.status === 'fail').length,
      warnings: checks.filter((check) => check.status === 'warning').length,
      failedBlockingChecks,
    },
    checks,
  };
  const serialized = JSON.stringify(report);
  for (const key of SECRET_ENVIRONMENT) {
    const secret = env[key];
    if (secret && serialized.includes(secret)) throw new Error('setup readiness report contains secret material');
  }
  return report;
}
