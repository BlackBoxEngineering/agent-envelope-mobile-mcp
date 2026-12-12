import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assessLocalSetup } from '../src/setup/readiness.js';

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-setup-'));
  const artifacts = join(directory, 'artifacts');
  await mkdir(artifacts);
  const delegatePath = join(directory, 'delegate.json');
  const destinationsPath = join(directory, 'destinations.json');
  const observerKeyPath = join(directory, 'observer.key');
  const fleetPath = join(directory, 'fleet.json');
  const manifestPath = join(artifacts, 'manifest.json');
  await writeJson(delegatePath, {
    type: 'agentenvelope.mintDelegate',
    version: 1,
    delegateId: 'ae-delegate-test',
    issuerSignature: `0x${'ab'.repeat(65)}`,
    domainSummary: { domainInfo: { type: 'agentenvelope.domainInfo', version: 1 } },
  });
  await writeJson(destinationsPath, { home: 'https://example.test/' });
  await writeFile(observerKeyPath, `0x${'12'.repeat(32)}\n`, { encoding: 'utf8', mode: 0o600 });
  await writeJson(fleetPath, {
    type: 'agentenvelope.mobileEmulatorFleet',
    version: 1,
    devices: [
      {
        deviceId: 'device-01', avdName: 'Phone_One', serial: 'emulator-5554', snapshotId: null,
        readOnly: false, personaId: 'routine-commuter-v1', deviceProfileId: 'phone-one',
      },
      {
        deviceId: 'device-02', avdName: 'Phone_Two', serial: 'emulator-5556', snapshotId: null,
        readOnly: false, personaId: 'field-worker-v1', deviceProfileId: 'phone-two',
      },
    ],
  });
  const packageFiles = ['agent-envelope-sdk-1.0.0.tgz', 'agent-envelope-mcp-1.0.0.tgz', 'agent-envelope-mobile-mcp-0.1.0.tgz'];
  const packages = [];
  for (const [index, file] of packageFiles.entries()) {
    const content = Buffer.from(`sealed-package-${index}`);
    await writeFile(join(artifacts, file), content);
    packages.push({
      file,
      bytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    });
  }
  await writeJson(manifestPath, {
    type: 'agentenvelope.mobileLocalArtifactManifest',
    version: 1,
    distribution: 'local-only',
    publicRegistryPublication: false,
    packages,
  });
  const env = {
    AE_API_BASE_URL: 'https://governance.example.test/v1',
    AE_API_KEY: 'secret-api-key-that-must-not-appear',
    AE_OWNER_USER_ID: 'owner-01',
    AE_CAMPAIGN_ID: 'campaign-01',
    AE_DEVICE_ID: 'device-01',
    AE_DELEGATE_FILE: delegatePath,
    AE_DESTINATIONS_FILE: destinationsPath,
    AE_BOT_KEY: 'secret-bot-key-that-must-not-appear',
    AE_MINT_MATERIAL: 'secret-mint-material-that-must-not-appear',
    AE_PERSONA_SEED: 'persona-seed',
    AE_OBSERVER_MODE: 'process',
    AE_OBSERVER_KEY_FILE: observerKeyPath,
    AE_FLEET_CONFIG_FILE: fleetPath,
    AE_ADB_PATH: '/tools/adb',
    AE_EMULATOR_PATH: '/tools/emulator',
    AE_AI_PROVIDER: 'local',
    AE_LOCAL_AI_MODEL: 'gpt-oss:20b',
    AE_LOCAL_AI_URL: 'http://127.0.0.1:11434/v1/chat/completions',
    AE_LOCAL_ARTIFACT_MANIFEST: manifestPath,
  };
  return { directory, env, artifacts, manifestPath };
}

const execute = async (file, arguments_) => {
  if (file === '/tools/adb' && arguments_[0] === 'version') return { stdout: 'Android Debug Bridge version 1.0.41\n' };
  if (file === '/tools/emulator' && arguments_[0] === '-list-avds') return { stdout: 'Phone_One\nPhone_Two\n' };
  throw new Error('unexpected tool invocation');
};

const fetchImpl = async () => ({
  ok: true,
  async json() { return { data: [{ id: 'gpt-oss:20b' }] }; },
});

test('local setup readiness verifies a complete sealed configuration without exposing secrets', async () => {
  const setup = await fixture();
  try {
    const report = await assessLocalSetup({
      env: setup.env,
      cwd: setup.directory,
      platform: 'win32',
      nodeVersion: '22.20.0',
      execute,
      fetchImpl,
      now: () => new Date('2026-09-28T12:00:00.000Z'),
    });

    assert.equal(report.ready, true);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.warnings, 1);
    assert.equal(report.checks.find((check) => check.id === 'observer.permissions').status, 'warning');
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes(setup.env.AE_API_KEY), false);
    assert.equal(serialized.includes(setup.env.AE_BOT_KEY), false);
    assert.equal(serialized.includes(setup.env.AE_MINT_MATERIAL), false);
  } finally {
    await rm(setup.directory, { recursive: true, force: true });
  }
});

test('local setup readiness fails closed when required configuration and model service are unavailable', async () => {
  const setup = await fixture();
  try {
    delete setup.env.AE_API_KEY;
    const report = await assessLocalSetup({
      env: setup.env,
      cwd: setup.directory,
      platform: 'win32',
      nodeVersion: '18.20.0',
      execute,
      fetchImpl: async () => { throw new Error('connection detail must not escape'); },
    });

    assert.equal(report.ready, false);
    assert.deepEqual(
      report.checks.filter((check) => check.status === 'fail').map((check) => check.id),
      ['runtime.node', 'governance.environment', 'planner.provider'],
    );
    assert.equal(JSON.stringify(report).includes('connection detail'), false);
  } finally {
    await rm(setup.directory, { recursive: true, force: true });
  }
});

test('local setup readiness rejects a changed sealed package', async () => {
  const setup = await fixture();
  try {
    const manifest = JSON.parse(await readFile(setup.manifestPath, 'utf8'));
    await writeFile(join(setup.artifacts, manifest.packages[0].file), 'changed-package');
    const report = await assessLocalSetup({
      env: setup.env,
      cwd: setup.directory,
      platform: 'win32',
      nodeVersion: '22.20.0',
      execute,
      fetchImpl,
    });

    assert.equal(report.ready, false);
    assert.deepEqual(
      report.checks.find((check) => check.id === 'artifact.bundle'),
      { id: 'artifact.bundle', status: 'fail', blocking: true, reason: 'artifact_digest_mismatch' },
    );
  } finally {
    await rm(setup.directory, { recursive: true, force: true });
  }
});
