#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const executeFile = promisify(execFile);
const PACKAGE_PATTERNS = {
  'agent-envelope-sdk': /^agent-envelope-sdk-[0-9]+\.[0-9]+\.[0-9]+\.tgz$/u,
  'agent-envelope-mcp': /^agent-envelope-mcp-[0-9]+\.[0-9]+\.[0-9]+\.tgz$/u,
  'agent-envelope-mobile-mcp': /^agent-envelope-mobile-mcp-[0-9]+\.[0-9]+\.[0-9]+\.tgz$/u,
};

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

function parseJson(bytes) {
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function resolveNpmCli(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.npm_execpath?.endsWith('.js') ? process.env.npm_execpath : null,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js') : null,
  ].filter(Boolean).map((path) => resolve(path));
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  throw new Error('npm CLI could not be located; pass --npm with the npm-cli.js path');
}

async function loadSealedPackages(bundleDirectory) {
  const manifestPath = resolve(bundleDirectory, 'sealed-artifact-manifest.json');
  const manifest = parseJson(await readFile(manifestPath));
  if (manifest?.type !== 'agentenvelope.mobileLocalArtifactManifest'
    || manifest.version !== 1
    || manifest.distribution !== 'local-only'
    || manifest.publicRegistryPublication !== false
    || !Array.isArray(manifest.packages)
    || manifest.packages.length !== 3) {
    throw new Error('sealed artifact manifest is invalid');
  }
  const packages = {};
  for (const [name, pattern] of Object.entries(PACKAGE_PATTERNS)) {
    const entry = manifest.packages.find((candidate) => pattern.test(candidate?.file ?? ''));
    if (!entry
      || !Number.isSafeInteger(entry.bytes)
      || entry.bytes < 1
      || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? '')) {
      throw new Error(`sealed package entry is invalid: ${name}`);
    }
    const path = resolve(bundleDirectory, entry.file);
    if (!inside(bundleDirectory, path)) throw new Error(`sealed package path is invalid: ${name}`);
    const bytes = await readFile(path);
    if (bytes.length !== entry.bytes || digest(bytes) !== entry.sha256) {
      throw new Error(`sealed package integrity check failed: ${name}`);
    }
    packages[name] = { ...entry, sourcePath: path };
  }
  return packages;
}

export async function installLocalBundle({
  bundleDirectory,
  targetDirectory,
  allowRegistry = false,
  npmCliPath = null,
  execute = executeFile,
  now = () => new Date(),
} = {}) {
  if (typeof bundleDirectory !== 'string' || !bundleDirectory.trim()) throw new Error('bundle directory is required');
  if (typeof targetDirectory !== 'string' || !targetDirectory.trim()) throw new Error('target directory is required');
  const bundle = resolve(bundleDirectory);
  const target = resolve(targetDirectory);
  if (target === parse(target).root || inside(bundle, target) || inside(target, bundle)) {
    throw new Error('installation target is unsafe');
  }
  if (await exists(target)) throw new Error('installation target already exists');
  const packages = await loadSealedPackages(bundle);
  const npmCli = await resolveNpmCli(npmCliPath);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const staging = resolve(parent, `.${parse(target).name}.${process.pid}.${randomUUID()}.tmp`);
  if (!inside(parent, staging)) throw new Error('installation staging path is unsafe');
  const artifactDirectory = join(staging, 'data', 'artifacts', 'mobile-mcp-local');
  await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
  try {
    const dependencies = {};
    for (const [name, entry] of Object.entries(packages)) {
      await copyFile(entry.sourcePath, resolve(artifactDirectory, entry.file), 1);
      dependencies[name] = `file:data/artifacts/mobile-mcp-local/${entry.file}`;
    }
    await copyFile(resolve(bundle, 'sealed-artifact-manifest.json'), resolve(artifactDirectory, 'manifest.json'), 1);
    const packageDocument = {
      name: 'agent-envelope-mobile-mcp-local',
      version: '0.0.0-private',
      private: true,
      type: 'module',
      scripts: {
        'setup:prepare': 'agent-envelope-mobile-setup --prepare --static',
        'setup:check': 'node --env-file=.env.local node_modules/agent-envelope-mobile-mcp/bin/agent-envelope-mobile-setup.js',
        'setup:check:static': 'node --env-file=.env.local node_modules/agent-envelope-mobile-mcp/bin/agent-envelope-mobile-setup.js --static',
        start: 'node --env-file=.env.local node_modules/agent-envelope-mobile-mcp/bin/agent-envelope-mobile-mcp.js',
      },
      dependencies,
    };
    await writeFile(resolve(staging, 'package.json'), `${JSON.stringify(packageDocument, null, 2)}\n`, {
      encoding: 'utf8', flag: 'wx', mode: 0o600,
    });
    const installArguments = [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund'];
    if (!allowRegistry) installArguments.push('--offline');
    await execute(process.execPath, installArguments, { cwd: staging, windowsHide: true, timeout: 10 * 60 * 1000 });
    await copyFile(
      resolve(staging, 'node_modules', 'agent-envelope-mobile-mcp', '.env.example'),
      resolve(staging, '.env.example'),
      1,
    );
    await cp(
      resolve(staging, 'node_modules', 'agent-envelope-mobile-mcp', 'config'),
      resolve(staging, 'config'),
      { recursive: true, errorOnExist: true, force: false },
    );
    const setupCli = resolve(staging, 'node_modules', 'agent-envelope-mobile-mcp', 'bin', 'agent-envelope-mobile-setup.js');
    await execute(process.execPath, [setupCli, '--prepare', '--static'], {
      cwd: staging, windowsHide: true, timeout: 30_000,
    });
    await execute(process.execPath, [
      '--input-type=module',
      '-e',
      "const runtime=await import('agent-envelope-mobile-mcp');const setup=await import('agent-envelope-mobile-mcp/setup-readiness');if(typeof runtime.createMobileMcpServer!=='function'||typeof setup.assessLocalSetup!=='function')process.exit(1);",
    ], { cwd: staging, windowsHide: true, timeout: 30_000 });
    await rename(staging, target);
    return {
      type: 'agentenvelope.mobileLocalInstallation',
      version: 1,
      installedAt: now().toISOString(),
      status: 'installed',
      packageCount: Object.keys(packages).length,
      registryAccessAllowed: allowRegistry,
      targetDirectory: target,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

function parseArguments(arguments_) {
  const options = { target: null, npm: null, allowRegistry: false };
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === '--target' && arguments_[index + 1]) options.target = arguments_[index += 1];
    else if (argument === '--npm' && arguments_[index + 1]) options.npm = arguments_[index += 1];
    else if (argument === '--allow-registry') options.allowRegistry = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else throw new Error(`unknown or incomplete argument: ${argument}`);
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write('Usage: node install-local.js --target PATH [--npm PATH] [--allow-registry]\n');
    return;
  }
  if (!options.target) throw new Error('--target is required');
  const report = await installLocalBundle({
    bundleDirectory: dirname(fileURLToPath(import.meta.url)),
    targetDirectory: options.target,
    npmCliPath: options.npm,
    allowRegistry: options.allowRegistry,
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'local installation failed'}\n`);
    process.exitCode = 1;
  });
}
