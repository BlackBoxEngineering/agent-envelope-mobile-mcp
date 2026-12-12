import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const DEFAULT_MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_BUNDLE_BYTES = 12 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACTS = 12;

function safeSegment(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error(`${label} is not a safe evidence path segment`);
  }
  return value;
}

function artifactBytes(content) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content);
  throw new Error('evidence artifact content must be text or bytes');
}

function sha256(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function portablePath(value) {
  return value.split(sep).join('/');
}

export class FileEvidenceStore {
  constructor({
    rootDirectory,
    maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES,
    maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES,
    maxArtifacts = DEFAULT_MAX_ARTIFACTS,
  }) {
    if (!rootDirectory?.trim()) throw new Error('evidence root directory is required');
    if (!Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 1) throw new Error('maxArtifactBytes is invalid');
    if (!Number.isSafeInteger(maxBundleBytes) || maxBundleBytes < maxArtifactBytes) throw new Error('maxBundleBytes is invalid');
    if (!Number.isSafeInteger(maxArtifacts) || maxArtifacts < 1) throw new Error('maxArtifacts is invalid');
    this.rootDirectory = rootDirectory;
    this.maxArtifactBytes = maxArtifactBytes;
    this.maxBundleBytes = maxBundleBytes;
    this.maxArtifacts = maxArtifacts;
  }

  async retain({ campaignId, deviceId, recordId, evidenceId, artifacts }) {
    const segments = [
      safeSegment(campaignId, 'campaignId'),
      safeSegment(deviceId, 'deviceId'),
      safeSegment(recordId, 'recordId'),
      safeSegment(evidenceId, 'evidenceId'),
    ];
    if (!Array.isArray(artifacts) || artifacts.length === 0) throw new Error('at least one evidence artifact is required');
    if (artifacts.length > this.maxArtifacts) throw new Error('evidence artifact count exceeds the configured limit');

    const bundleDirectory = join(this.rootDirectory, ...segments);
    const stagingDirectory = `${bundleDirectory}.tmp-${process.pid}-${randomUUID()}`;
    await mkdir(stagingDirectory, { recursive: true });
    const entries = [];
    let totalBytes = 0;
    try {
      for (const [index, artifact] of artifacts.entries()) {
        const kind = safeSegment(artifact.kind, 'artifact kind');
        const extension = safeSegment(artifact.extension, 'artifact extension').toLowerCase();
        if (!/^[a-z0-9]{1,12}$/.test(extension)) throw new Error('artifact extension is invalid');
        if (typeof artifact.mediaType !== 'string' || !artifact.mediaType.trim()) throw new Error('artifact mediaType is required');
        const bytes = artifactBytes(artifact.content);
        if (bytes.length > this.maxArtifactBytes) throw new Error(`${kind} exceeds the per-artifact byte limit`);
        totalBytes += bytes.length;
        if (totalBytes > this.maxBundleBytes) throw new Error('evidence bundle exceeds the configured byte limit');
        const file = `${String(index + 1).padStart(2, '0')}-${kind}.${extension}`;
        await writeFile(join(stagingDirectory, file), bytes, { flag: 'wx', mode: 0o600 });
        entries.push({
          kind,
          mediaType: artifact.mediaType,
          file,
          sizeBytes: bytes.length,
          sha256: sha256(bytes),
        });
      }
      const bundleRef = portablePath(relative(this.rootDirectory, bundleDirectory));
      const manifest = {
        type: 'agentenvelope.localEvidenceBundle',
        version: 1,
        campaignId,
        deviceId,
        recordId,
        evidenceId,
        bundleRef,
        artifactCount: entries.length,
        totalBytes,
        artifacts: entries,
        retainedAt: new Date().toISOString(),
      };
      await writeFile(join(stagingDirectory, 'bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      await mkdir(join(this.rootDirectory, ...segments.slice(0, -1)), { recursive: true });
      await rename(stagingDirectory, bundleDirectory);
      return {
        type: manifest.type,
        version: manifest.version,
        bundleRef,
        artifactCount: entries.length,
        totalBytes,
        artifacts: entries,
      };
    } catch (error) {
      await rm(stagingDirectory, { recursive: true, force: true });
      throw error;
    }
  }

  async finalize({ bundleRef, evidence, finding }) {
    const segments = bundleRef?.split('/') ?? [];
    if (segments.length !== 4) throw new Error('evidence bundle reference is invalid');
    for (const [index, segment] of segments.entries()) safeSegment(segment, `bundle segment ${index + 1}`);
    if (evidence?.artifactBundle?.bundleRef !== bundleRef) throw new Error('evidence does not reference the target bundle');
    const bundleDirectory = join(this.rootDirectory, ...segments);
    await writeFile(join(bundleDirectory, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    if (finding) {
      await writeFile(join(bundleDirectory, 'finding.json'), `${JSON.stringify(finding, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    }
  }
}
