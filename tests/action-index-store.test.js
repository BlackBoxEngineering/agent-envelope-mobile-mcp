import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { FileActionIndexStore } from '../src/governance/action-index-store.js';

test('file action index store does not reuse an index after authority restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-index-'));
  const checkedDirectory = resolve(directory);
  assert.ok(checkedDirectory.startsWith(resolve(tmpdir())));
  try {
    const path = join(checkedDirectory, 'indexes.json');
    const firstRuntime = createDemoRuntime({ actionIndexStore: new FileActionIndexStore({ path }) });
    const first = await firstRuntime.authority.admit({
      deviceId: 'device-01',
      operation: 'phone.open_destination',
      resources: ['device:device-01', 'destination:home'],
      argumentsHash: 'first-arguments-hash',
      evidenceProfileId: 'browser-open-v1',
    });

    const restartedRuntime = createDemoRuntime({ actionIndexStore: new FileActionIndexStore({ path }) });
    const second = await restartedRuntime.authority.admit({
      deviceId: 'device-01',
      operation: 'phone.open_destination',
      resources: ['device:device-01', 'destination:home'],
      argumentsHash: 'second-arguments-hash',
      evidenceProfileId: 'browser-open-v1',
    });

    assert.equal(first.payload.actionIndex, 0);
    assert.equal(second.payload.actionIndex, 1);
    const state = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(state.delegates[0].delegateId, firstRuntime.delegate.delegateId);
    assert.equal(state.delegates[0].lastAllocated, 1);
  } finally {
    await rm(checkedDirectory, { recursive: true, force: true });
  }
});

test('file action index store serializes concurrent reservations in one process and enforces the range', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-index-'));
  const checkedDirectory = resolve(directory);
  assert.ok(checkedDirectory.startsWith(resolve(tmpdir())));
  try {
    const path = join(checkedDirectory, 'indexes.json');
    const firstStore = new FileActionIndexStore({ path });
    const secondStore = new FileActionIndexStore({ path });
    const request = { delegateId: 'delegate-1', min: 4, max: 6 };
    const allocated = await Promise.all([
      firstStore.reserve(request),
      secondStore.reserve(request),
      firstStore.reserve(request),
    ]);

    assert.deepEqual(allocated, [4, 5, 6]);
    assert.equal(await secondStore.reserve(request), null);
  } finally {
    await rm(checkedDirectory, { recursive: true, force: true });
  }
});

test('file action index store fails closed on corrupt state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-index-'));
  const checkedDirectory = resolve(directory);
  assert.ok(checkedDirectory.startsWith(resolve(tmpdir())));
  try {
    const path = join(checkedDirectory, 'indexes.json');
    await writeFile(path, '{not-json', 'utf8');
    const store = new FileActionIndexStore({ path });
    await assert.rejects(
      store.reserve({ delegateId: 'delegate-1', min: 0, max: 10 }),
      /invalid JSON/,
    );
  } finally {
    await rm(checkedDirectory, { recursive: true, force: true });
  }
});
