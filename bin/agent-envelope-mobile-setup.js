#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { prepareLocalSetup } from '../src/setup/prepare.js';
import { assessLocalSetup } from '../src/setup/readiness.js';

const HELP = `Usage: agent-envelope-mobile-setup [--prepare] [--json] [--static] [--output PATH]

Checks local AgentEnvelope Mobile MCP readiness without starting an emulator or publishing a package.
  --prepare      create missing private local files and directories without overwriting them
  --json         print the verifier-safe JSON report
  --static       skip the local-model service probe
  --output PATH  write the JSON report atomically
`;

const LABELS = {
  'runtime.node': 'Node.js runtime',
  'governance.environment': 'Governance configuration',
  'governance.delegate': 'Signed delegate handoff',
  'mobile.destinations': 'Approved destinations',
  'observer.key': 'Observer signing key',
  'observer.permissions': 'Observer key permissions',
  'fleet.configuration': 'Fleet configuration',
  'android.adb': 'Android Debug Bridge',
  'android.emulator': 'Android Emulator tools',
  'android.avds': 'Configured Android devices',
  'planner.provider': 'Persona planner',
  'artifact.bundle': 'Sealed local package bundle',
};

const ACTIONS = {
  node_version_unsupported: 'Install Node.js 20 or later.',
  required_environment_missing: 'Complete the listed settings in .env.local.',
  delegate_handoff_unavailable: 'Set AE_DELEGATE_FILE to the signed Portal delegate handoff.',
  delegate_handoff_invalid: 'Export the signed delegate handoff again from AgentEnvelope Portal.',
  destinations_unavailable: 'Set AE_DESTINATIONS_FILE to the approved destination map.',
  destinations_invalid: 'Use opaque destination ids mapped to HTTPS URLs.',
  observer_process_mode_required: 'Set AE_OBSERVER_MODE=process for acceptance runs.',
  observer_key_unavailable: 'Set AE_OBSERVER_KEY_FILE to the local observer signing-key file.',
  observer_key_invalid: 'Provide a 32-byte hexadecimal observer seed in the key file.',
  observer_key_permissions_too_broad: 'Restrict the observer key file to the runtime account.',
  windows_acl_manual_confirmation_required: 'Confirm the observer key ACL grants access only to the runtime account and administrators.',
  fleet_configuration_invalid: 'Correct AE_FLEET_CONFIG_FILE using the supplied fleet examples.',
  adb_unavailable: 'Install Android SDK platform-tools or set AE_ADB_PATH.',
  emulator_tool_unavailable: 'Install Android Emulator tools or set AE_EMULATOR_PATH.',
  fleet_avds_missing: 'Create the missing AVDs with the dry-run-first provisioning command.',
  planner_configuration_incomplete: 'Complete the selected planner settings in .env.local.',
  planner_provider_unsupported: 'Select deterministic, local or bedrock in AE_AI_PROVIDER.',
  local_model_endpoint_invalid: 'Set AE_LOCAL_AI_URL to the loopback OpenAI-compatible endpoint.',
  local_model_configuration_invalid: 'Set a local model id and a credential-free loopback endpoint.',
  local_model_unavailable: 'Start the local model service and rerun the check.',
  local_model_not_installed: 'Install the configured local model and rerun the check.',
  artifact_manifest_invalid: 'Rebuild the sealed local-only package bundle and manifest.',
  artifact_digest_mismatch: 'Rebuild the sealed bundle because a package no longer matches its manifest.',
  artifact_bundle_unavailable: 'Set AE_LOCAL_ARTIFACT_MANIFEST to the sealed local bundle manifest.',
};

function parseArguments(arguments_) {
  const options = { prepare: false, json: false, static: false, output: null };
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === '--prepare') options.prepare = true;
    else if (argument === '--json') options.json = true;
    else if (argument === '--static') options.static = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--output' && arguments_[index + 1]) options.output = arguments_[index += 1];
    else throw new Error(`unknown or incomplete argument: ${argument}`);
  }
  return options;
}

async function writeJsonAtomic(path, value) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, target);
}

function humanReport(report) {
  const lines = [
    `AgentEnvelope Mobile MCP local setup: ${report.ready ? 'READY' : 'NOT READY'}`,
    `${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.warnings} warnings`,
    '',
  ];
  for (const check of report.checks) {
    const detail = check.reason === 'required_environment_missing'
      ? ` (${check.details.missingKeys.join(', ')})`
      : check.reason === 'fleet_avds_missing'
        ? ` (${check.details.missingAvdCount} missing)`
        : '';
    lines.push(`${check.status.toUpperCase().padEnd(7)} ${LABELS[check.id] ?? check.id}${detail}`);
  }
  const actions = report.checks.filter((check) => check.status !== 'pass' && ACTIONS[check.reason]);
  if (actions.length) {
    lines.push('', 'Next actions:');
    actions.forEach((check, index) => lines.push(`${index + 1}. ${ACTIONS[check.reason]}`));
  }
  return lines.join('\n');
}

const options = parseArguments(process.argv.slice(2));
if (options.help) {
  process.stdout.write(HELP);
} else {
  if (options.prepare) {
    const preparation = await prepareLocalSetup();
    if (options.output) await writeJsonAtomic(options.output, preparation);
    process.stdout.write(options.json
      ? `${JSON.stringify(preparation, null, 2)}\n`
      : `Local preparation: ${preparation.created.length} created, ${preparation.retained.length} retained, 0 external actions\nRun npm run setup:check:static next.\n`);
  } else {
    const report = await assessLocalSetup({ probeServices: !options.static });
    if (options.output) await writeJsonAtomic(options.output, report);
    process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : humanReport(report)}\n`);
    if (!report.ready) process.exitCode = 1;
  }
}
