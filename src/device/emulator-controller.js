import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SAFE_AVD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function checkedName(value, label) {
  if (typeof value !== 'string' || !SAFE_AVD.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

async function defaultRunner(file, args, options) {
  return execFileAsync(file, args, options);
}

function defaultLauncher(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ processId: child.pid });
    });
  });
}

function output(result) {
  return typeof result === 'string' ? result : result?.stdout ?? '';
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export class AndroidEmulatorController {
  constructor({
    avdName,
    serial,
    emulatorPath,
    adbPath,
    snapshotId = null,
    readOnly = false,
    bootTimeoutMs = 120_000,
    commandTimeoutMs = 15_000,
    pollIntervalMs = 1_000,
    runner = defaultRunner,
    launcher = defaultLauncher,
    clock = () => Date.now(),
    sleep = delay,
    isProcessAlive = processIsAlive,
  }) {
    this.avdName = checkedName(avdName, 'AVD name');
    this.serial = checkedName(serial, 'Android serial');
    this.snapshotId = snapshotId ? checkedName(snapshotId, 'AVD snapshot id') : null;
    if (typeof readOnly !== 'boolean') throw new Error('readOnly must be a boolean');
    const portMatch = this.serial.match(/^emulator-(\d{4})$/);
    const port = Number(portMatch?.[1]);
    if (!portMatch || !Number.isSafeInteger(port) || port < 5554 || port > 5682 || port % 2 !== 0) {
      throw new Error('Android emulator serial must contain an even port from 5554 to 5682');
    }
    this.port = port;
    this.readOnly = readOnly;
    if (!emulatorPath?.trim() || !adbPath?.trim()) throw new Error('emulatorPath and adbPath are required');
    for (const [label, value] of Object.entries({ bootTimeoutMs, commandTimeoutMs, pollIntervalMs })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive safe integer`);
    }
    if (typeof runner !== 'function' || typeof launcher !== 'function' || typeof clock !== 'function' || typeof sleep !== 'function' || typeof isProcessAlive !== 'function') {
      throw new Error('emulator controller dependencies are invalid');
    }
    this.emulatorPath = emulatorPath;
    this.adbPath = adbPath;
    this.bootTimeoutMs = bootTimeoutMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.runner = runner;
    this.launcher = launcher;
    this.clock = clock;
    this.sleep = sleep;
    this.isProcessAlive = isProcessAlive;
  }

  async start() {
    const existing = await this.probeHealth();
    if (existing.healthy) {
      return { serial: this.serial, avdName: this.avdName, bootMode: 'existing', processId: null, health: existing, attempts: [] };
    }

    const initialStop = await this.stop({ waitForLateStart: true });
    if (!initialStop.stopped) {
      throw new Error(`Android emulator port could not be cleared before launch: ${initialStop.reason}`);
    }
    const modes = this.snapshotId ? ['snapshot', 'cold'] : ['cold'];
    const attempts = [];
    for (const bootMode of modes) {
      const args = ['-avd', this.avdName, '-port', String(this.port), '-no-boot-anim', '-no-window'];
      if (this.readOnly) args.push('-read-only');
      if (bootMode === 'snapshot') args.push('-snapshot', this.snapshotId);
      else args.push('-no-snapshot-load');
      const launch = await this.launcher(this.emulatorPath, args);
      const health = await this.#waitForHealth();
      attempts.push({ bootMode, processId: launch?.processId ?? null, health });
      if (health.healthy) {
        return {
          serial: this.serial,
          avdName: this.avdName,
          snapshotId: bootMode === 'snapshot' ? this.snapshotId : null,
          bootMode,
          processId: launch?.processId ?? null,
          health,
          attempts,
        };
      }
      const stopped = await this.stop({ waitForLateStart: true, processId: launch?.processId ?? null });
      if (!stopped.stopped) {
        throw new Error(`Android emulator could not be stopped safely before ${bootMode === 'snapshot' ? 'cold-boot fallback' : 'exit'}: ${stopped.reason}`);
      }
    }
    const reasons = attempts.map((attempt) => `${attempt.bootMode}: ${attempt.health.reason}`).join('; ');
    throw new Error(`Android emulator failed health checks (${reasons})`);
  }

  async probeHealth() {
    try {
      const state = output(await this.#adb(['get-state'])).trim();
      if (state !== 'device') return { healthy: false, state: state || 'unknown', bootCompleted: false, activityManagerReady: false, reason: `ADB state is ${state || 'unknown'}` };
      const bootCompleted = output(await this.#adb(['shell', 'getprop', 'sys.boot_completed'])).trim() === '1';
      if (!bootCompleted) return { healthy: false, state, bootCompleted, activityManagerReady: false, reason: 'Android boot is incomplete' };
      const activityDump = output(await this.#adb(['shell', 'dumpsys', 'activity', 'activities']));
      const activityManagerReady = activityDump.includes('ACTIVITY MANAGER ACTIVITIES');
      return {
        healthy: activityManagerReady,
        state,
        bootCompleted,
        activityManagerReady,
        reason: activityManagerReady ? null : 'Android activity manager did not return a valid response',
      };
    } catch (error) {
      return {
        healthy: false,
        state: 'unavailable',
        bootCompleted: false,
        activityManagerReady: false,
        reason: error instanceof Error ? error.message : 'emulator health probe failed',
      };
    }
  }

  async stop({ waitForLateStart = false, processId = null } = {}) {
    const deadline = this.clock() + Math.min(this.bootTimeoutMs, 15_000);
    let killSent = false;
    while (this.clock() <= deadline) {
      try {
        const state = output(await this.#adb(['get-state'])).trim();
        if (state === 'device' && !killSent) {
          await this.#adb(['emu', 'kill']);
          killSent = true;
        }
      } catch {
        // A late-starting emulator can be temporarily absent from ADB.
      }
      const listed = await this.#isSerialListed();
      const alive = processId ? this.isProcessAlive(processId) : false;
      if (!listed && (!processId || !alive)) return { stopped: true };
      if (!waitForLateStart && !killSent) return { stopped: false, reason: 'emulator was listed but not reachable' };
      if (this.clock() >= deadline) break;
      await this.sleep(Math.min(this.pollIntervalMs, deadline - this.clock()));
    }
    return { stopped: false, reason: killSent ? 'emulator did not stop before timeout' : 'late-starting emulator never became reachable for shutdown' };
  }

  async #waitForHealth() {
    const deadline = this.clock() + this.bootTimeoutMs;
    let last = { healthy: false, reason: 'emulator health was not checked' };
    while (this.clock() <= deadline) {
      last = await this.probeHealth();
      if (last.healthy) return last;
      if (this.clock() >= deadline) break;
      await this.sleep(Math.min(this.pollIntervalMs, deadline - this.clock()));
    }
    return last;
  }

  #adb(args) {
    return this.runner(this.adbPath, ['-s', this.serial, ...args], {
      encoding: 'utf8',
      timeout: this.commandTimeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
  }

  async #isSerialListed() {
    try {
      const result = await this.runner(this.adbPath, ['devices'], {
        encoding: 'utf8',
        timeout: this.commandTimeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      return output(result).split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === this.serial);
    } catch {
      return true;
    }
  }
}
