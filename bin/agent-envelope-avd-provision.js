#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { resolveEmulatorPath } from '../src/device/emulator-config.js';
import { applyFleetAvdProvisioning, listInstalledAvds, loadSourceAvdMetadata, planFleetAvdProvisioning } from '../src/fleet/avd-provisioning.js';
import { loadEmulatorFleetConfig } from '../src/fleet/emulator-fleet-config.js';

const execute = promisify(execFile);
const PERSONAS = ['routine-commuter-v1', 'field-worker-v1', 'social-user-v1', 'low-engagement-user-v1', 'accessibility-slow-input-v1'];

function positiveInteger(name, fallback) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer`);
  return value;
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

const apply = process.argv.includes('--apply');
const unknown = process.argv.slice(2).find((argument) => argument !== '--apply');
if (unknown) throw new Error(`unknown argument: ${unknown}`);
const avdManagerPath = process.env.AE_AVDMANAGER_PATH?.trim() || '';
if (apply && !avdManagerPath) throw new Error('AE_AVDMANAGER_PATH is required with --apply');
const fleetConfigPath = resolve(process.env.AE_FLEET_CONFIG_FILE?.trim() || join(process.cwd(), 'config', 'fleet-emulators.example.json'));
const fleetConfig = await loadEmulatorFleetConfig(fleetConfigPath);
const sourceAvdName = process.env.AE_AVD_PROVISION_SOURCE?.trim() || fleetConfig.devices[0].avdName;
const source = await loadSourceAvdMetadata({
  avdRoot: resolve(process.env.AE_AVD_ROOT?.trim() || join(homedir(), '.android', 'avd')),
  avdName: sourceAvdName,
});
const plan = planFleetAvdProvisioning({
  fleetConfig,
  source,
  installedAvds: await listInstalledAvds({ emulatorPath: resolveEmulatorPath(), execute }),
  targetCount: positiveInteger('AE_AVD_TARGET_COUNT', 5),
  namePrefix: process.env.AE_AVD_NAME_PREFIX?.trim() || 'AgentEnvelope_Mobile',
  personaIds: PERSONAS,
});
const result = apply ? await applyFleetAvdProvisioning({ plan, avdManagerPath: resolve(avdManagerPath) }) : plan;
const outputPath = resolve(process.env.AE_AVD_PROVISION_PLAN_FILE?.trim() || join(process.cwd(), 'data', 'fleet', 'avd-provisioning-plan.json'));
await writeJson(outputPath, result);
console.log(JSON.stringify({
  mode: result.mode,
  source: result.source,
  targetCount: result.targetCount,
  plannedAvds: result.tasks.map((task) => task.avdName),
  outputPath,
  applyConfigured: Boolean(avdManagerPath),
}, null, 2));
