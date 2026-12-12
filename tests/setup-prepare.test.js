import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { prepareLocalSetup } from '../src/setup/prepare.js';

test('local preparation creates private runtime inputs once and retains them on repeat', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-prepare-'));
  try {
    await writeFile(join(directory, '.env.example'), 'AE_OBSERVER_KEY_FILE=./private/template-observer.key\n', 'utf8');
    const first = await prepareLocalSetup({ cwd: directory, env: {} });
    const environment = await readFile(join(directory, '.env.local'), 'utf8');
    const key = await readFile(join(directory, 'private', 'template-observer.key'), 'utf8');
    const second = await prepareLocalSetup({ cwd: directory, env: {} });

    assert.equal(first.externalActions, 0);
    assert.equal(first.created.includes('environment-file'), true);
    assert.equal(first.created.includes('observer-key'), true);
    assert.equal(environment, 'AE_OBSERVER_KEY_FILE=./private/template-observer.key\n');
    assert.match(key, /^0x[a-f0-9]{64}\n$/);
    assert.equal(second.created.length, 0);
    assert.equal(second.retained.includes('environment-file'), true);
    assert.equal(second.retained.includes('observer-key'), true);
    assert.equal(await readFile(join(directory, 'private', 'template-observer.key'), 'utf8'), key);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('local preparation refuses key and data paths outside the installation directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-prepare-'));
  try {
    await writeFile(join(directory, '.env.example'), '', 'utf8');
    await assert.rejects(
      prepareLocalSetup({ cwd: directory, env: { AE_OBSERVER_KEY_FILE: '../outside.key' } }),
      /observer key path must remain inside/u,
    );
    await assert.rejects(
      prepareLocalSetup({ cwd: directory, env: { AE_EVIDENCE_DIR: '../outside-evidence' } }),
      /evidence-directory must remain inside/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('local preparation retains the observer path already configured in the environment file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-prepare-'));
  try {
    await writeFile(join(directory, '.env.example'), '', 'utf8');
    await writeFile(join(directory, '.env.local'), 'AE_OBSERVER_KEY_FILE=./private/observer.seed\n', 'utf8');
    const report = await prepareLocalSetup({ cwd: directory, env: {} });

    assert.equal(report.created.includes('observer-key'), true);
    assert.match(await readFile(join(directory, 'private', 'observer.seed'), 'utf8'), /^0x[a-f0-9]{64}\n$/);
    await assert.rejects(readFile(join(directory, 'data', 'observer.key'), 'utf8'), /ENOENT/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
