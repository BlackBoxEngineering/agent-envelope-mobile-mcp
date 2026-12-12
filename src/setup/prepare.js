import { randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

function inside(root, target) {
  const path = relative(root, target);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function writePrivateFile(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

async function retainedPathEnvironment(path) {
  const allowed = new Set([
    'AE_OBSERVER_KEY_FILE',
    'AE_EVIDENCE_DIR',
    'AE_SOAK_REPORT_DIR',
    'AE_FLEET_EVIDENCE_DIR',
    'AE_FLEET_OBSERVER_KEY_DIR',
    'AE_FLEET_REPORT_DIR',
  ]);
  try {
    const values = {};
    for (const line of (await readFile(path, 'utf8')).split(/\r?\n/u)) {
      const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/u);
      if (!match || !allowed.has(match[1])) continue;
      const value = match[2].trim().replace(/^(?:"(.*)"|'(.*)')$/u, '$1$2');
      if (value) values[match[1]] = value;
    }
    return values;
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
}

export async function prepareLocalSetup({ cwd = process.cwd(), env = process.env } = {}) {
  const root = resolve(cwd);
  const environmentPath = resolve(root, '.env.local');
  const environmentTemplatePath = resolve(root, '.env.example');
  const environmentExists = await exists(environmentPath);
  const retainedEnvironment = await retainedPathEnvironment(environmentExists ? environmentPath : environmentTemplatePath);
  const configuration = { ...retainedEnvironment, ...env };
  const observerKeyPath = resolve(root, configuration.AE_OBSERVER_KEY_FILE?.trim() || 'data/observer.key');
  if (!inside(root, observerKeyPath)) throw new Error('observer key path must remain inside the local installation directory');

  const directoryEntries = [
    ['evidence-directory', configuration.AE_EVIDENCE_DIR?.trim() || 'data/evidence'],
    ['soak-report-directory', configuration.AE_SOAK_REPORT_DIR?.trim() || 'data/soak'],
    ['fleet-evidence-directory', configuration.AE_FLEET_EVIDENCE_DIR?.trim() || 'data/fleet/evidence'],
    ['fleet-observer-key-directory', configuration.AE_FLEET_OBSERVER_KEY_DIR?.trim() || 'data/fleet/observer-keys'],
    ['fleet-report-directory', configuration.AE_FLEET_REPORT_DIR?.trim() || 'data/fleet/reports'],
  ].map(([id, path]) => [id, resolve(root, path)]);
  const escaped = directoryEntries.find(([, path]) => !inside(root, path));
  if (escaped) throw new Error(`${escaped[0]} must remain inside the local installation directory`);

  const created = [];
  const retained = [];
  for (const [id, path] of directoryEntries) {
    if (await exists(path)) retained.push(id);
    else {
      await mkdir(path, { recursive: true });
      created.push(id);
    }
  }

  if (environmentExists) retained.push('environment-file');
  else {
    await writePrivateFile(environmentPath, await readFile(environmentTemplatePath, 'utf8'));
    created.push('environment-file');
  }

  if (await exists(observerKeyPath)) retained.push('observer-key');
  else {
    await writePrivateFile(observerKeyPath, `0x${randomBytes(32).toString('hex')}\n`);
    created.push('observer-key');
  }

  return {
    type: 'agentenvelope.mobileLocalSetupPreparation',
    version: 1,
    created,
    retained,
    externalActions: 0,
  };
}
