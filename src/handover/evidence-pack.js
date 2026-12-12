import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ALLOWED_KINDS = new Set(['document', 'report', 'artifact', 'installer']);
const ALLOWED_REPORT_TYPES = new Set([
  'agentenvelope.mobileAdversarialAssuranceReport',
  'agentenvelope.mobileAndroidAssuranceReport',
  'agentenvelope.mobileAndroidBuildDifferentialTrial',
  'agentenvelope.mobileAndroidFleetAcceptance',
  'agentenvelope.mobileLocalArtifactManifest',
  'agentenvelope.mobileLocalPlannerComparison',
  'agentenvelope.mobileLocalSetupReadiness',
  'agentenvelope.mobilePersonaSoakAssessment',
  'agentenvelope.mobilePersonaSoakReport',
]);
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

function inside(root, target) {
  const path = relative(root, target);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function parseJson(bytes) {
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validateRelativeSource(source) {
  return typeof source === 'string'
    && source.length > 0
    && !isAbsolute(source)
    && !source.split(/[\\/]/u).includes('..');
}

export function validateHandoverPlan(plan) {
  if (plan?.type !== 'agentenvelope.mobileHandoverPlan' || plan.version !== 1) {
    throw new Error('handover plan has an unsupported format');
  }
  if (!SAFE_ID.test(plan.packId ?? '')) throw new Error('handover pack id is invalid');
  if (!validateRelativeSource(plan.artifactManifest)) throw new Error('artifact manifest path is invalid');
  if (!Array.isArray(plan.entries) || plan.entries.length < 1 || plan.entries.length > 64) {
    throw new Error('handover plan must contain between one and 64 entries');
  }
  const ids = new Set();
  const targets = new Set();
  const entries = plan.entries.map((entry) => {
    const allowedKeys = new Set(['id', 'kind', 'source', 'target', 'expectedType']);
    const unknown = Object.keys(entry ?? {}).find((key) => !allowedKeys.has(key));
    if (unknown) throw new Error(`handover entry field is not allowed: ${unknown}`);
    if (!SAFE_ID.test(entry?.id ?? '') || ids.has(entry.id)) throw new Error('handover entry id is invalid or duplicated');
    if (!ALLOWED_KINDS.has(entry.kind)) throw new Error(`handover entry kind is invalid: ${entry?.kind}`);
    if (!validateRelativeSource(entry.source)) throw new Error(`handover entry source is invalid: ${entry.id}`);
    if (!SAFE_FILE.test(entry.target ?? '') || basename(entry.target) !== entry.target || targets.has(entry.target)) {
      throw new Error(`handover entry target is invalid or duplicated: ${entry.id}`);
    }
    if (entry.kind === 'report' && !ALLOWED_REPORT_TYPES.has(entry.expectedType)) {
      throw new Error(`handover report type is not allowlisted: ${entry.id}`);
    }
    if (entry.kind !== 'report' && entry.expectedType !== undefined) {
      throw new Error(`handover expectedType is only valid for reports: ${entry.id}`);
    }
    if (entry.kind === 'document' && !entry.target.endsWith('.md')) {
      throw new Error(`handover document target must be Markdown: ${entry.id}`);
    }
    if (entry.kind === 'artifact' && !entry.target.endsWith('.tgz')) {
      throw new Error(`handover artifact target must be a tarball: ${entry.id}`);
    }
    if (entry.kind === 'installer' && !entry.target.endsWith('.js')) {
      throw new Error(`handover installer target must be JavaScript: ${entry.id}`);
    }
    ids.add(entry.id);
    targets.add(entry.target);
    return { ...entry };
  });
  const artifactManifestEntries = entries.filter((entry) => entry.kind === 'report'
    && entry.expectedType === 'agentenvelope.mobileLocalArtifactManifest');
  if (artifactManifestEntries.length !== 1 || artifactManifestEntries[0].source !== plan.artifactManifest) {
    throw new Error('handover plan must copy its sealed artifact manifest exactly once');
  }
  return {
    type: plan.type,
    version: 1,
    packId: plan.packId,
    artifactManifest: plan.artifactManifest,
    entries,
  };
}

export async function loadHandoverPlan(path) {
  return validateHandoverPlan(parseJson(await readFile(path)));
}

async function loadArtifactManifest(root, source) {
  const path = resolve(root, source);
  if (!inside(root, path) || !inside(await realpath(root), await realpath(path))) {
    throw new Error('artifact manifest must remain inside the project directory');
  }
  const bytes = await readFile(path);
  const manifest = parseJson(bytes);
  if (manifest?.type !== 'agentenvelope.mobileLocalArtifactManifest'
    || manifest.version !== 1
    || manifest.distribution !== 'local-only'
    || manifest.publicRegistryPublication !== false
    || !Array.isArray(manifest.packages)) {
    throw new Error('sealed artifact manifest is invalid');
  }
  return { manifest, sha256: digest(bytes) };
}

export async function buildHandoverEvidencePack({
  plan,
  rootDirectory = process.cwd(),
  outputRoot = 'data/handover',
  now = () => new Date(),
} = {}) {
  const validated = validateHandoverPlan(plan);
  const root = resolve(rootDirectory);
  const canonicalRoot = await realpath(root);
  const targetRoot = resolve(root, outputRoot);
  if (!inside(root, targetRoot)) throw new Error('handover output root must remain inside the project directory');
  const finalDirectory = resolve(targetRoot, validated.packId);
  if (!inside(targetRoot, finalDirectory)) throw new Error('handover pack path is invalid');
  try {
    await stat(finalDirectory);
    throw new Error('handover pack already exists and is immutable');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const { manifest: artifactManifest, sha256: artifactManifestSha256 } = await loadArtifactManifest(
    root,
    validated.artifactManifest,
  );
  const sealedArtifacts = new Map(artifactManifest.packages.map((entry) => [entry.file, entry]));
  const prepared = [];
  let totalBytes = 0;
  for (const entry of validated.entries) {
    const sourcePath = resolve(root, entry.source);
    if (!inside(root, sourcePath) || !inside(canonicalRoot, await realpath(sourcePath))) {
      throw new Error(`handover source escapes the project directory: ${entry.id}`);
    }
    const bytes = await readFile(sourcePath);
    if (bytes.length < 1 || bytes.length > MAX_ENTRY_BYTES) throw new Error(`handover entry size is invalid: ${entry.id}`);
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('handover pack exceeds the total size limit');
    const sha256 = digest(bytes);
    let documentType = null;
    let documentVersion = null;
    if (entry.kind === 'report') {
      const report = parseJson(bytes);
      if (report?.type !== entry.expectedType || report.version !== 1) {
        throw new Error(`handover report type or version does not match: ${entry.id}`);
      }
      documentType = report.type;
      documentVersion = report.version;
    }
    if (entry.kind === 'artifact') {
      const sealed = sealedArtifacts.get(basename(entry.source));
      if (!sealed || sealed.sha256 !== sha256 || sealed.bytes !== bytes.length) {
        throw new Error(`handover artifact does not match the sealed bundle: ${entry.id}`);
      }
    }
    prepared.push({ entry, sourcePath, bytes, sha256, documentType, documentVersion });
  }

  await mkdir(targetRoot, { recursive: true });
  if (!inside(canonicalRoot, await realpath(targetRoot))) {
    throw new Error('handover output root resolves outside the project directory');
  }
  const stagingDirectory = resolve(targetRoot, `.${validated.packId}.${process.pid}.${randomUUID()}.tmp`);
  if (!inside(targetRoot, stagingDirectory)) throw new Error('handover staging path is invalid');
  await mkdir(stagingDirectory, { recursive: false, mode: 0o700 });
  try {
    for (const item of prepared) {
      await copyFile(item.sourcePath, resolve(stagingDirectory, item.entry.target), 1);
    }
    const packManifest = {
      type: 'agentenvelope.mobileHandoverEvidencePack',
      version: 1,
      packId: validated.packId,
      createdAt: now().toISOString(),
      distribution: 'local-only',
      publicRegistryPublication: false,
      externalActions: 0,
      artifactManifestSha256,
      entryCount: prepared.length,
      totalBytes,
      entries: prepared.map((item) => ({
        id: item.entry.id,
        kind: item.entry.kind,
        file: item.entry.target,
        bytes: item.bytes.length,
        sha256: item.sha256,
        ...(item.documentType ? { documentType: item.documentType, documentVersion: item.documentVersion } : {}),
      })),
    };
    await writeFile(resolve(stagingDirectory, 'manifest.json'), `${JSON.stringify(packManifest, null, 2)}\n`, {
      encoding: 'utf8', flag: 'wx', mode: 0o600,
    });
    await rename(stagingDirectory, finalDirectory);
    return { ...packManifest, outputDirectory: finalDirectory };
  } catch (error) {
    await rm(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyHandoverEvidencePack({ directory } = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('handover pack directory is required');
  const packDirectory = resolve(directory);
  const manifest = parseJson(await readFile(resolve(packDirectory, 'manifest.json')));
  if (manifest?.type !== 'agentenvelope.mobileHandoverEvidencePack'
    || manifest.version !== 1
    || !SAFE_ID.test(manifest.packId ?? '')
    || manifest.distribution !== 'local-only'
    || manifest.publicRegistryPublication !== false
    || manifest.externalActions !== 0
    || !Array.isArray(manifest.entries)
    || manifest.entryCount !== manifest.entries.length
    || !Number.isSafeInteger(manifest.totalBytes)
    || manifest.totalBytes < 1
    || !/^[a-f0-9]{64}$/.test(manifest.artifactManifestSha256 ?? '')) {
    throw new Error('handover pack manifest is invalid');
  }
  const expectedFiles = new Set(['manifest.json']);
  let totalBytes = 0;
  let sealedManifestMatches = false;
  for (const entry of manifest.entries) {
    if (!SAFE_ID.test(entry?.id ?? '')
      || !ALLOWED_KINDS.has(entry.kind)
      || !SAFE_FILE.test(entry.file ?? '')
      || basename(entry.file) !== entry.file
      || expectedFiles.has(entry.file)
      || !Number.isSafeInteger(entry.bytes)
      || entry.bytes < 1
      || entry.bytes > MAX_ENTRY_BYTES
      || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? '')) {
      throw new Error('handover pack entry is invalid');
    }
    if (entry.kind === 'report'
      && (!ALLOWED_REPORT_TYPES.has(entry.documentType) || entry.documentVersion !== 1)) {
      throw new Error(`handover report metadata is invalid: ${entry.id}`);
    }
    if (entry.kind !== 'report' && (entry.documentType !== undefined || entry.documentVersion !== undefined)) {
      throw new Error(`handover non-report metadata is invalid: ${entry.id}`);
    }
    const bytes = await readFile(resolve(packDirectory, entry.file));
    if (bytes.length !== entry.bytes || digest(bytes) !== entry.sha256) {
      throw new Error(`handover entry integrity check failed: ${entry.id}`);
    }
    if (entry.kind === 'report') {
      const report = parseJson(bytes);
      if (report?.type !== entry.documentType || report.version !== entry.documentVersion) {
        throw new Error(`handover report content does not match its manifest: ${entry.id}`);
      }
      if (entry.documentType === 'agentenvelope.mobileLocalArtifactManifest') {
        if (sealedManifestMatches || entry.sha256 !== manifest.artifactManifestSha256) {
          throw new Error('handover sealed artifact manifest binding is invalid');
        }
        sealedManifestMatches = true;
      }
    }
    expectedFiles.add(entry.file);
    totalBytes += entry.bytes;
  }
  if (!sealedManifestMatches || totalBytes !== manifest.totalBytes || totalBytes > MAX_TOTAL_BYTES) {
    throw new Error('handover pack aggregate binding is invalid');
  }
  const actualFiles = await readdir(packDirectory, { withFileTypes: true });
  if (actualFiles.some((entry) => !entry.isFile() || !expectedFiles.has(entry.name))
    || actualFiles.length !== expectedFiles.size) {
    throw new Error('handover pack contains missing or unplanned files');
  }
  return {
    type: 'agentenvelope.mobileHandoverEvidencePackVerification',
    version: 1,
    packId: manifest.packId,
    passed: true,
    entryCount: manifest.entryCount,
    totalBytes: manifest.totalBytes,
    artifactManifestSha256: manifest.artifactManifestSha256,
    externalActions: 0,
  };
}
