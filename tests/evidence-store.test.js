import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { FileEvidenceStore } from '../src/evidence/file-store.js';

function hash(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

test('file evidence store retains bounded artifacts and returns verifier-safe hashes', async (t) => {
  const rootDirectory = await mkdtemp(join(tmpdir(), 'ae-mobile-evidence-'));
  t.after(() => rm(rootDirectory, { recursive: true, force: true }));
  const store = new FileEvidenceStore({ rootDirectory });
  const logcat = 'FATAL EXCEPTION: main\n';
  const screenshot = Buffer.from('89504e470d0a1a0a', 'hex');

  const bundle = await store.retain({
    campaignId: 'campaign-1',
    deviceId: 'device-01',
    recordId: 'ae-action-123',
    evidenceId: 'ae-evidence-123',
    artifacts: [
      { kind: 'logcat', extension: 'log', mediaType: 'text/plain', content: logcat },
      { kind: 'screenshot', extension: 'png', mediaType: 'image/png', content: screenshot },
    ],
  });

  assert.equal(bundle.artifactCount, 2);
  assert.equal(bundle.artifacts[0].sha256, hash(Buffer.from(logcat)));
  assert.equal(bundle.artifacts[1].sha256, hash(screenshot));
  assert.equal(bundle.bundleRef, 'campaign-1/device-01/ae-action-123/ae-evidence-123');
  const manifest = JSON.parse(await readFile(join(rootDirectory, bundle.bundleRef, 'bundle.json'), 'utf8'));
  assert.deepEqual(manifest.artifacts, bundle.artifacts);
  assert.equal(await readFile(join(rootDirectory, bundle.bundleRef, bundle.artifacts[0].file), 'utf8'), logcat);
});

test('file evidence store rejects unsafe paths and oversized artifacts', async (t) => {
  const rootDirectory = await mkdtemp(join(tmpdir(), 'ae-mobile-evidence-'));
  t.after(() => rm(rootDirectory, { recursive: true, force: true }));
  const store = new FileEvidenceStore({ rootDirectory, maxArtifactBytes: 8, maxBundleBytes: 16 });
  const request = {
    campaignId: 'campaign-1',
    deviceId: 'device-01',
    recordId: 'ae-action-123',
    evidenceId: 'ae-evidence-123',
    artifacts: [{ kind: 'logcat', extension: 'log', mediaType: 'text/plain', content: '123456789' }],
  };

  await assert.rejects(store.retain(request), /per-artifact byte limit/);
  await assert.rejects(store.retain({ ...request, deviceId: '../escape' }), /safe evidence path segment/);
});
