import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';

import { validateEmulatorFleetConfig } from './emulator-fleet-config.js';

const execFileAsync = promisify(execFile);
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_PACKAGE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function checkedName(value, label) {
  if (typeof value !== 'string' || !SAFE_NAME.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function parseProperties(source) {
  const properties = new Map();
  for (const line of source.split(/\r?\n/u)) {
    const separator = line.indexOf('=');
    if (separator > 0) properties.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  return properties;
}

function packageIdFromImageDirectory(value) {
  const segments = value.split(/[\\/]+/u).filter(Boolean);
  if (segments.length !== 4 || segments[0] !== 'system-images' || segments.some((segment) => !SAFE_PACKAGE_SEGMENT.test(segment))) {
    throw new Error('source AVD system image directory is invalid');
  }
  return segments.join(';');
}

export function parseSourceAvdMetadata({ avdName, pointerSource, configSource }) {
  const pointer = parseProperties(pointerSource);
  const config = parseProperties(configSource);
  const sourceAvdId = checkedName(config.get('AvdId') ?? avdName, 'source AVD id');
  if (sourceAvdId !== avdName) throw new Error('source AVD id does not match its pointer name');
  const target = config.get('target') ?? pointer.get('target');
  if (!/^android-\d{2,3}$/u.test(target ?? '')) throw new Error('source AVD target is invalid');
  return {
    avdName,
    target,
    packageId: packageIdFromImageDirectory(config.get('image.sysdir.1') ?? ''),
    deviceName: checkedName(config.get('hw.device.name') ?? '', 'source AVD device name'),
    displayName: (config.get('avd.ini.displayname') ?? avdName).slice(0, 128),
  };
}

export async function loadSourceAvdMetadata({ avdRoot, avdName }) {
  const safeAvdName = checkedName(avdName, 'source AVD name');
  const root = resolve(avdRoot);
  const pointerSource = await readFile(resolve(root, `${safeAvdName}.ini`), 'utf8');
  const configuredPath = parseProperties(pointerSource).get('path');
  if (!configuredPath) throw new Error('source AVD pointer has no path');
  const avdPath = resolve(configuredPath);
  const pathFromRoot = relative(root, avdPath);
  if (!pathFromRoot || pathFromRoot.startsWith('..') || isAbsolute(pathFromRoot)) {
    throw new Error('source AVD path must remain inside the AVD root');
  }
  const configSource = await readFile(resolve(avdPath, 'config.ini'), 'utf8');
  return parseSourceAvdMetadata({ avdName: safeAvdName, pointerSource, configSource });
}

export async function listInstalledAvds({ emulatorPath, execute = execFileAsync }) {
  const { stdout } = await execute(emulatorPath, ['-list-avds'], {
    encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
  });
  const names = stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
  if (names.length > 128 || names.some((name) => !SAFE_NAME.test(name))) throw new Error('emulator returned invalid AVD names');
  return [...new Set(names)].sort();
}

export function planFleetAvdProvisioning({ fleetConfig, source, installedAvds, targetCount, namePrefix = 'AgentEnvelope_Mobile', personaIds }) {
  const fleet = validateEmulatorFleetConfig(fleetConfig);
  checkedName(namePrefix, 'AVD name prefix');
  if (!Number.isSafeInteger(targetCount) || targetCount <= fleet.devices.length || targetCount > 20) {
    throw new Error(`target AVD count must be between ${fleet.devices.length + 1} and 20`);
  }
  if (!Array.isArray(installedAvds) || installedAvds.some((name) => !SAFE_NAME.test(name))) throw new Error('installed AVD names are invalid');
  if (!Array.isArray(personaIds) || !personaIds.length || personaIds.some((id) => !SAFE_NAME.test(id))) throw new Error('persona ids are invalid');
  const sourceDevice = fleet.devices.find((device) => device.avdName === source.avdName);
  if (!sourceDevice) throw new Error('source AVD is not present in the fleet configuration');
  const usedAvds = new Set([...installedAvds, ...fleet.devices.map((device) => device.avdName)]);
  const usedDevices = new Set(fleet.devices.map((device) => device.deviceId));
  const usedSerials = new Set(fleet.devices.map((device) => device.serial));
  const devices = [...fleet.devices];
  const tasks = [];
  let port = Math.max(...fleet.devices.map((device) => Number(device.serial.slice('emulator-'.length)))) + 2;
  for (let index = fleet.devices.length + 1; index <= targetCount; index += 1) {
    const suffix = String(index).padStart(2, '0');
    const deviceId = `device-${suffix}`;
    const avdName = `${namePrefix}_${suffix}`;
    const serial = `emulator-${port}`;
    if (!SAFE_NAME.test(avdName)) throw new Error(`planned AVD name is invalid: ${avdName}`);
    if (usedAvds.has(avdName)) throw new Error(`planned AVD already exists: ${avdName}`);
    if (usedDevices.has(deviceId)) throw new Error(`planned device id already exists: ${deviceId}`);
    if (usedSerials.has(serial) || port > 5682) throw new Error(`planned emulator port is unavailable: ${port}`);
    usedAvds.add(avdName);
    usedDevices.add(deviceId);
    usedSerials.add(serial);
    devices.push({
      deviceId,
      avdName,
      serial,
      snapshotId: null,
      readOnly: false,
      personaId: personaIds[(index - 1) % personaIds.length],
      deviceProfileId: sourceDevice.deviceProfileId,
    });
    tasks.push({ avdName, packageId: source.packageId, deviceName: source.deviceName, target: source.target });
    port += 2;
  }
  return {
    type: 'agentenvelope.mobileAvdProvisioningPlan',
    version: 1,
    mode: 'dry-run',
    source,
    targetCount,
    tasks,
    fleetConfig: validateEmulatorFleetConfig({ ...fleet, devices }),
  };
}

export function resolveAvdManagerInvocation(file, args, { platform = process.platform, javaHome = process.env.JAVA_HOME } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('avdmanager path is required');
  if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) throw new Error('avdmanager arguments are invalid');
  if (platform !== 'win32' || !['.bat', '.cmd'].includes(win32.extname(file).toLowerCase())) return { file, args };
  const toolRoot = win32.resolve(win32.dirname(file), '..');
  const classpath = win32.join(toolRoot, 'lib', 'avdmanager-classpath.jar');
  const javaPath = javaHome?.trim() ? win32.join(javaHome, 'bin', 'java.exe') : 'java';
  return {
    file: javaPath,
    args: [
      `-Dcom.android.sdkmanager.toolsdir=${toolRoot}`,
      '-classpath',
      classpath,
      'com.android.sdklib.tool.AvdManagerCli',
      ...args,
    ],
    requiredClasspath: classpath,
  };
}

function defaultCreateAvd(file, task, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const invocation = resolveAvdManagerInvocation(file, ['create', 'avd', '--name', task.avdName, '--package', task.packageId, '--device', task.deviceName]);
    if (invocation.requiredClasspath && !existsSync(invocation.requiredClasspath)) {
      reject(new Error('avdmanager classpath is unavailable'));
      return;
    }
    const child = spawn(invocation.file, invocation.args, {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let outputSize = 0;
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const onData = (chunk) => { outputSize += chunk.length; if (outputSize > 128 * 1024) child.kill(); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise({ avdName: task.avdName });
      else reject(new Error(`avdmanager failed for ${task.avdName} with exit code ${code}`));
    });
    child.stdin.end('no\n');
  });
}

export async function applyFleetAvdProvisioning({ plan, avdManagerPath, createAvd = defaultCreateAvd }) {
  if (plan?.type !== 'agentenvelope.mobileAvdProvisioningPlan' || plan.version !== 1 || plan.mode !== 'dry-run') {
    throw new Error('AVD provisioning plan is invalid');
  }
  if (!avdManagerPath?.trim()) throw new Error('avdmanager path is required for apply');
  const created = [];
  for (const task of plan.tasks) created.push(await createAvd(avdManagerPath, task));
  return { ...plan, mode: 'applied', created };
}
