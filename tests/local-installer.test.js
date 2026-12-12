import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { installLocalBundle } from '../scripts/install-local.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ae-mobile-install-'));
  const bundle = join(root, 'bundle');
  const npmCli = join(root, 'npm-cli.js');
  await mkdir(bundle);
  await writeFile(npmCli, '// npm fixture\n', 'utf8');
  const files = [
    'agent-envelope-sdk-1.4.6.tgz',
    'agent-envelope-mcp-1.2.0.tgz',
    'agent-envelope-mobile-mcp-0.1.0.tgz',
  ];
  const packages = [];
  for (const file of files) {
    const content = Buffer.from(`sealed:${file}`);
    await writeFile(join(bundle, file), content);
    packages.push({ file, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') });
  }
  await writeFile(join(bundle, 'sealed-artifact-manifest.json'), JSON.stringify({
    type: 'agentenvelope.mobileLocalArtifactManifest',
    version: 1,
    distribution: 'local-only',
    publicRegistryPublication: false,
    packages,
  }), 'utf8');
  return { root, bundle, npmCli, packages };
}

function executor(calls) {
  return async (file, arguments_, options) => {
    calls.push({ file, arguments: [...arguments_], cwd: options.cwd });
    if (arguments_[1] === 'install') {
      const mobile = join(options.cwd, 'node_modules', 'agent-envelope-mobile-mcp');
      await mkdir(join(mobile, 'bin'), { recursive: true });
      await mkdir(join(mobile, 'config'), { recursive: true });
      await writeFile(join(mobile, '.env.example'), 'AE_OBSERVER_KEY_FILE=./data/observer.key\n', 'utf8');
      await writeFile(join(mobile, 'bin', 'agent-envelope-mobile-setup.js'), '// setup fixture\n', 'utf8');
      await writeFile(join(mobile, 'config', 'fleet.json'), '{}\n', 'utf8');
    }
    return { stdout: '', stderr: '' };
  };
}

test('local installer verifies the sealed bundle and stages an offline private installation', async () => {
  const setup = await fixture();
  const calls = [];
  const target = join(setup.root, 'installed');
  try {
    const report = await installLocalBundle({
      bundleDirectory: setup.bundle,
      targetDirectory: target,
      npmCliPath: setup.npmCli,
      execute: executor(calls),
      now: () => new Date('2026-09-28T17:00:00.000Z'),
    });
    const packageDocument = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));

    assert.equal(report.status, 'installed');
    assert.equal(report.registryAccessAllowed, false);
    assert.equal(report.packageCount, 3);
    assert.equal(packageDocument.private, true);
    assert.equal(
      packageDocument.dependencies['agent-envelope-mobile-mcp'],
      'file:data/artifacts/mobile-mcp-local/agent-envelope-mobile-mcp-0.1.0.tgz',
    );
    assert.match(packageDocument.scripts['setup:check'], /--env-file=\.env\.local/u);
    assert.match(packageDocument.scripts['setup:check:static'], /--env-file=\.env\.local.*--static/u);
    assert.match(packageDocument.scripts.start, /--env-file=\.env\.local/u);
    assert.equal(calls[0].file, process.execPath);
    assert.equal(calls[0].arguments.includes('--offline'), true);
    assert.equal(calls.length, 3);
    assert.equal(await readFile(join(target, '.env.example'), 'utf8'), 'AE_OBSERVER_KEY_FILE=./data/observer.key\n');
    assert.equal(
      JSON.parse(await readFile(join(target, 'data', 'artifacts', 'mobile-mcp-local', 'manifest.json'), 'utf8')).distribution,
      'local-only',
    );
    assert.equal(await readFile(join(target, 'config', 'fleet.json'), 'utf8'), '{}\n');
    await assert.rejects(
      installLocalBundle({
        bundleDirectory: setup.bundle, targetDirectory: target, npmCliPath: setup.npmCli, execute: executor([]),
      }),
      /target already exists/u,
    );
  } finally {
    await rm(setup.root, { recursive: true, force: true });
  }
});

test('local installer requires explicit registry access and refuses unsafe targets', async () => {
  const setup = await fixture();
  const calls = [];
  try {
    await assert.rejects(
      installLocalBundle({
        bundleDirectory: setup.bundle,
        targetDirectory: join(setup.bundle, 'nested'),
        npmCliPath: setup.npmCli,
        execute: executor(calls),
      }),
      /target is unsafe/u,
    );
    const report = await installLocalBundle({
      bundleDirectory: setup.bundle,
      targetDirectory: join(setup.root, 'registry-install'),
      npmCliPath: setup.npmCli,
      allowRegistry: true,
      execute: executor(calls),
    });
    const installCall = calls.find((call) => call.arguments[1] === 'install');
    assert.equal(report.registryAccessAllowed, true);
    assert.equal(installCall.arguments.includes('--offline'), false);
  } finally {
    await rm(setup.root, { recursive: true, force: true });
  }
});

test('local installer rejects a package changed after the sealed manifest was written', async () => {
  const setup = await fixture();
  try {
    await writeFile(join(setup.bundle, setup.packages[0].file), 'changed', 'utf8');
    await assert.rejects(
      installLocalBundle({
        bundleDirectory: setup.bundle,
        targetDirectory: join(setup.root, 'installed'),
        npmCliPath: setup.npmCli,
        execute: executor([]),
      }),
      /integrity check failed/u,
    );
  } finally {
    await rm(setup.root, { recursive: true, force: true });
  }
});
