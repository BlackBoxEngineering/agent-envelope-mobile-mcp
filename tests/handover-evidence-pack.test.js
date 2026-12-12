import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildHandoverEvidencePack, validateHandoverPlan, verifyHandoverEvidencePack } from '../src/handover/evidence-pack.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ae-mobile-handover-'));
  await mkdir(join(root, 'docs'));
  await mkdir(join(root, 'reports'));
  await mkdir(join(root, 'artifacts'));
  await writeFile(join(root, 'docs', 'architecture.md'), '# Architecture\n', 'utf8');
  await writeFile(join(root, 'reports', 'assurance.json'), JSON.stringify({
    type: 'agentenvelope.mobileAndroidAssuranceReport', version: 1, passed: true,
  }), 'utf8');
  const artifact = Buffer.from('sealed-mobile-package');
  await writeFile(join(root, 'artifacts', 'mobile.tgz'), artifact);
  await writeFile(join(root, 'artifacts', 'manifest.json'), JSON.stringify({
    type: 'agentenvelope.mobileLocalArtifactManifest',
    version: 1,
    distribution: 'local-only',
    publicRegistryPublication: false,
    packages: [{
      file: 'mobile.tgz',
      bytes: artifact.length,
      sha256: createHash('sha256').update(artifact).digest('hex'),
    }],
  }), 'utf8');
  const plan = {
    type: 'agentenvelope.mobileHandoverPlan',
    version: 1,
    packId: 'acceptance-pack-01',
    artifactManifest: 'artifacts/manifest.json',
    entries: [
      {
        id: 'artifact-manifest', kind: 'report', source: 'artifacts/manifest.json', target: 'artifact-manifest.json',
        expectedType: 'agentenvelope.mobileLocalArtifactManifest',
      },
      { id: 'architecture', kind: 'document', source: 'docs/architecture.md', target: 'architecture.md' },
      {
        id: 'assurance', kind: 'report', source: 'reports/assurance.json', target: 'assurance.json',
        expectedType: 'agentenvelope.mobileAndroidAssuranceReport',
      },
      { id: 'mobile-package', kind: 'artifact', source: 'artifacts/mobile.tgz', target: 'mobile.tgz' },
    ],
  };
  return { root, plan };
}

test('handover evidence pack copies only planned inputs and seals their hashes', async () => {
  const setup = await fixture();
  try {
    const report = await buildHandoverEvidencePack({
      plan: setup.plan,
      rootDirectory: setup.root,
      outputRoot: 'output',
      now: () => new Date('2026-09-28T16:00:00.000Z'),
    });
    const manifest = JSON.parse(await readFile(join(report.outputDirectory, 'manifest.json'), 'utf8'));

    assert.equal(report.entryCount, 4);
    assert.equal(report.externalActions, 0);
    assert.equal(manifest.distribution, 'local-only');
    assert.equal(manifest.publicRegistryPublication, false);
    assert.deepEqual(
      manifest.entries.map((entry) => entry.file),
      ['artifact-manifest.json', 'architecture.md', 'assurance.json', 'mobile.tgz'],
    );
    assert.equal(manifest.entries.find((entry) => entry.id === 'assurance').documentType, 'agentenvelope.mobileAndroidAssuranceReport');
    assert.equal(
      manifest.entries.find((entry) => entry.id === 'mobile-package').sha256,
      createHash('sha256').update(await readFile(join(report.outputDirectory, 'mobile.tgz'))).digest('hex'),
    );
    assert.equal((await verifyHandoverEvidencePack({ directory: report.outputDirectory })).passed, true);
    await assert.rejects(
      buildHandoverEvidencePack({ plan: setup.plan, rootDirectory: setup.root, outputRoot: 'output' }),
      /already exists and is immutable/u,
    );
  } finally {
    await rm(setup.root, { recursive: true, force: true });
  }
});

test('handover evidence verifier rejects changed and unplanned files', async () => {
  const setup = await fixture();
  try {
    const report = await buildHandoverEvidencePack({
      plan: setup.plan, rootDirectory: setup.root, outputRoot: 'output',
    });
    await writeFile(join(report.outputDirectory, 'architecture.md'), '# Changed\n', 'utf8');
    await assert.rejects(
      verifyHandoverEvidencePack({ directory: report.outputDirectory }),
      /entry integrity check failed/u,
    );
    await writeFile(join(report.outputDirectory, 'architecture.md'), '# Architecture\n', 'utf8');
    await writeFile(join(report.outputDirectory, 'unplanned.txt'), 'extra', 'utf8');
    await assert.rejects(
      verifyHandoverEvidencePack({ directory: report.outputDirectory }),
      /missing or unplanned files/u,
    );
  } finally {
    await rm(setup.root, { recursive: true, force: true });
  }
});

test('handover plan rejects traversal, duplicate targets and unapproved report types', () => {
  const base = {
    type: 'agentenvelope.mobileHandoverPlan', version: 1, packId: 'pack-01',
    artifactManifest: 'artifacts/manifest.json',
  };
  const sealed = {
    id: 'artifact-manifest', kind: 'report', source: 'artifacts/manifest.json', target: 'artifact-manifest.json',
    expectedType: 'agentenvelope.mobileLocalArtifactManifest',
  };
  assert.throws(() => validateHandoverPlan({
    ...base,
    entries: [sealed, { id: 'escape', kind: 'document', source: '../secret', target: 'secret.md' }],
  }), /source is invalid/u);
  assert.throws(() => validateHandoverPlan({
    ...base,
    entries: [sealed,
      { id: 'one', kind: 'document', source: 'docs/one.md', target: 'same.md' },
      { id: 'two', kind: 'document', source: 'docs/two.md', target: 'same.md' },
    ],
  }), /target is invalid or duplicated/u);
  assert.throws(() => validateHandoverPlan({
    ...base,
    entries: [sealed, { id: 'unknown', kind: 'report', source: 'reports/unknown.json', target: 'unknown.json', expectedType: 'unknown.report' }],
  }), /report type is not allowlisted/u);
});

test('handover evidence pack rejects reports and artifacts that do not match their seals', async () => {
  const setup = await fixture();
  try {
    await writeFile(join(setup.root, 'reports', 'assurance.json'), JSON.stringify({ type: 'wrong.type', version: 1 }), 'utf8');
    await assert.rejects(
      buildHandoverEvidencePack({ plan: setup.plan, rootDirectory: setup.root, outputRoot: 'first-output' }),
      /report type or version does not match/u,
    );
    await writeFile(join(setup.root, 'reports', 'assurance.json'), JSON.stringify({
      type: 'agentenvelope.mobileAndroidAssuranceReport', version: 1,
    }), 'utf8');
    await writeFile(join(setup.root, 'artifacts', 'mobile.tgz'), 'changed-package', 'utf8');
    await assert.rejects(
      buildHandoverEvidencePack({ plan: setup.plan, rootDirectory: setup.root, outputRoot: 'second-output' }),
      /artifact does not match the sealed bundle/u,
    );
  } finally {
    await rm(setup.root, { recursive: true, force: true });
  }
});
