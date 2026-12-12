import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { verifyAction } from 'agent-envelope-sdk';

function safeBundleRef(bundleRef) {
  const segments = bundleRef?.split('/') ?? [];
  if (segments.length !== 4 || segments.some((segment) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(segment))) {
    throw new Error('replay bundle reference is invalid');
  }
  return segments;
}

function sha256(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export async function loadReplayBundle({ rootDirectory, bundleRef }) {
  const directory = join(rootDirectory, ...safeBundleRef(bundleRef));
  const [manifest, evidence, finding] = await Promise.all([
    readFile(join(directory, 'bundle.json'), 'utf8').then(JSON.parse),
    readFile(join(directory, 'evidence.json'), 'utf8').then(JSON.parse),
    readFile(join(directory, 'finding.json'), 'utf8').then(JSON.parse),
  ]);
  if (manifest.bundleRef !== bundleRef || evidence.artifactBundle?.bundleRef !== bundleRef) {
    throw new Error('replay bundle references do not match');
  }
  if (manifest.recordId !== evidence.recordId || manifest.evidenceId !== evidence.evidenceId) {
    throw new Error('replay manifest is not linked to the signed evidence');
  }
  if (manifest.artifactCount !== evidence.artifactBundle.artifactCount
    || manifest.totalBytes !== evidence.artifactBundle.totalBytes
    || JSON.stringify(manifest.artifacts) !== JSON.stringify(evidence.artifactBundle.artifacts)) {
    throw new Error('replay manifest does not match the signed artifact index');
  }
  if (finding.evidenceId !== evidence.evidenceId || finding.recordId !== evidence.recordId) {
    throw new Error('replay finding is not linked to the signed evidence');
  }
  const { signature, ...signedBody } = evidence;
  const signatureReport = verifyAction({
    message: signedBody,
    signature,
    expectedAddress: evidence.observerAddress,
  });
  if (!signatureReport.valid) throw new Error(`replay evidence signature is invalid: ${signatureReport.reason || 'unknown reason'}`);
  for (const artifact of manifest.artifacts) {
    const bytes = await readFile(join(directory, artifact.file));
    if (bytes.length !== artifact.sizeBytes || sha256(bytes) !== artifact.sha256) {
      throw new Error(`replay artifact failed integrity verification: ${artifact.kind}`);
    }
  }
  return { directory, manifest, evidence, finding };
}

export async function writeReplayOutcome({ directory, outcome }) {
  const path = join(directory, `replay-${Date.now()}.json`);
  await writeFile(path, `${JSON.stringify(outcome, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return path;
}
