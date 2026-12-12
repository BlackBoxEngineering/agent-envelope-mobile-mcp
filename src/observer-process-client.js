import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_WORKER_PATH = fileURLToPath(new URL('../bin/agent-envelope-observer-worker.js', import.meta.url));

export class ObserverProcessClient {
  constructor({
    observerId,
    campaignId,
    deviceId,
    serial,
    adbPath,
    evidenceDirectory,
    observerKeyFile,
    avdSnapshotId = null,
    workerPath = DEFAULT_WORKER_PATH,
    requestTimeoutMs = 90_000,
    spawn = fork,
  }) {
    for (const [label, value] of Object.entries({ observerId, campaignId, deviceId, serial, adbPath, evidenceDirectory, observerKeyFile })) {
      if (!value?.trim()) throw new Error(`${label} is required for the observer process`);
    }
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) throw new Error('observer request timeout is invalid');
    this.workerPath = workerPath;
    this.requestTimeoutMs = requestTimeoutMs;
    this.spawn = spawn;
    this.configuration = { observerId, campaignId, deviceId, serial, adbPath, evidenceDirectory, observerKeyFile, avdSnapshotId };
    this.pending = new Map();
    this.nextRequestId = 1;
    this.worker = null;
    this.ready = null;
    this.stderr = '';
  }

  async observeOpenDestination({ device: _device, ...payload }) {
    return this.#request('observeOpenDestination', payload);
  }

  async observeCaptureState({ device: _device, ...payload }) {
    return this.#request('observeCaptureState', payload);
  }

  async observeMapRoute({ device: _device, ...payload }) {
    return this.#request('observeMapRoute', payload);
  }

  async observeNetwork({ device: _device, ...payload }) {
    return this.#request('observeNetwork', payload);
  }

  async observeVpn({ device: _device, ...payload }) {
    return this.#request('observeVpn', payload);
  }

  async observeSms({ device: _device, ...payload }) {
    return this.#request('observeSms', payload);
  }

  async observeFaultFixture({ device: _device, ...payload }) {
    return this.#request('observeFaultFixture', payload);
  }

  get processId() {
    return this.worker?.pid ?? null;
  }

  async close() {
    if (!this.worker) return;
    const worker = this.worker;
    this.worker = null;
    this.ready = null;
    if (worker.connected) worker.disconnect();
    if (!worker.killed) worker.kill();
  }

  async #request(method, payload) {
    await this.#ensureWorker();
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`observer process timed out while running ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timeout });
      this.worker.send({ type: 'request', id, method, payload }, (error) => {
        if (!error) return;
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async #ensureWorker() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const inheritedEnvironment = {};
      for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE']) {
        if (process.env[name]) inheritedEnvironment[name] = process.env[name];
      }
      const worker = this.spawn(this.workerPath, [], {
        windowsHide: true,
        serialization: 'json',
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: {
          ...inheritedEnvironment,
          AE_OBSERVER_ID: this.configuration.observerId,
          AE_CAMPAIGN_ID: this.configuration.campaignId,
          AE_DEVICE_ID: this.configuration.deviceId,
          AE_ANDROID_SERIAL: this.configuration.serial,
          AE_ADB_PATH: this.configuration.adbPath,
          AE_EVIDENCE_DIR: this.configuration.evidenceDirectory,
          AE_OBSERVER_KEY_FILE: this.configuration.observerKeyFile,
          ...(this.configuration.avdSnapshotId ? { AE_AVD_SNAPSHOT_ID: this.configuration.avdSnapshotId } : {}),
        },
      });
      this.worker = worker;
      worker.stderr?.on('data', (chunk) => {
        this.stderr = `${this.stderr}${chunk.toString('utf8')}`.slice(-4096);
      });
      const fail = (error) => {
        if (this.worker === worker) {
          this.worker = null;
          this.ready = null;
        }
        reject(error);
        this.#rejectPending(error);
      };
      worker.once('error', fail);
      worker.once('exit', (code, signal) => {
        const reason = signal || code || 'unknown';
        fail(new Error(`observer process exited (${reason})${this.stderr ? `: ${this.stderr.trim()}` : ''}`));
      });
      worker.on('message', (message) => {
        if (message?.type === 'ready') {
          resolve();
          return;
        }
        if (message?.type !== 'response' || !Number.isSafeInteger(message.id)) return;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pending.delete(message.id);
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new Error(message.error || 'observer process request failed'));
      });
    });
    return this.ready;
  }

  #rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
