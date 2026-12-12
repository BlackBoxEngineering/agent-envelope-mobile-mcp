import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';

const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'transaction-store-worker.js');

function runWorker(path, mode, value) {
  return new Promise((resolveWorker, rejectWorker) => {
    const child = spawn(process.execPath, [workerPath, path, mode, value], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', rejectWorker);
    child.once('exit', (code) => {
      if (code !== 0) {
        rejectWorker(new Error(`transaction worker exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolveWorker(JSON.parse(stdout));
      } catch (error) {
        rejectWorker(new Error(`transaction worker returned invalid JSON: ${stdout}`, { cause: error }));
      }
    });
  });
}

async function withTemporaryDirectory(operation) {
  const directory = resolve(await mkdtemp(join(tmpdir(), 'ae-mobile-transaction-')));
  assert.ok(directory.startsWith(resolve(tmpdir())));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('transactional store allocates unique indexes across competing processes', async () => {
  await withTemporaryDirectory(async (directory) => {
    const path = join(directory, 'execution-state.json');
    const allocated = await Promise.all(
      Array.from({ length: 12 }, () => runWorker(path, 'reserve', 'delegate-1')),
    );
    assert.deepEqual(allocated.sort((a, b) => a - b), Array.from({ length: 12 }, (_, index) => index + 10));

    const restarted = new FileTransactionalExecutionStore({ path });
    assert.equal(await restarted.reserve({ delegateId: 'delegate-1', min: 10, max: 100 }), 22);
  });
});

test('transactional store permits one capability consumption across competing processes', async () => {
  await withTemporaryDirectory(async (directory) => {
    const path = join(directory, 'execution-state.json');
    const consumed = await Promise.all(
      Array.from({ length: 12 }, () => runWorker(path, 'consume', 'record-1:nonce-1')),
    );
    assert.equal(consumed.filter(Boolean).length, 1);

    const state = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(state.consumed.map((entry) => entry.key), ['record-1:nonce-1']);
  });
});

test('transactional store fails closed on corrupt state and releases its lock', async () => {
  await withTemporaryDirectory(async (directory) => {
    const path = join(directory, 'execution-state.json');
    await writeFile(path, '{broken', 'utf8');
    const store = new FileTransactionalExecutionStore({ path });
    await assert.rejects(() => store.consume('record-1:nonce-1'), /invalid JSON/);
    await assert.rejects(() => store.reserve({ delegateId: 'delegate-1', min: 0, max: 5 }), /invalid JSON/);
  });
});

test('transactional store recovers a stale lock owned by a dead process', async () => {
  await withTemporaryDirectory(async (directory) => {
    const path = join(directory, 'execution-state.json');
    const lockPath = `${path}.lock`;
    await mkdir(lockPath);
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({
      pid: 2147483647,
      token: 'abandoned',
      createdAt: '2000-01-01T00:00:00.000Z',
    }));
    const old = new Date('2000-01-01T00:00:00.000Z');
    await utimes(lockPath, old, old);

    const store = new FileTransactionalExecutionStore({ path, staleLockMs: 1, lockTimeoutMs: 1_000 });
    assert.equal(await store.consume('record-2:nonce-2'), true);
  });
});
