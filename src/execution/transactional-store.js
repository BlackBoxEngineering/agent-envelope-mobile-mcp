import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const STATE_TYPE = 'agentenvelope.mobileExecutionState';

function emptyState() {
  return {
    type: STATE_TYPE,
    version: 1,
    delegates: [],
    consumed: [],
    personas: [],
    fleetRuns: [],
  };
}

const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;
const FLEET_OUTCOME_STATUSES = new Set(['passed', 'failed', 'indeterminate', 'skipped']);

function validDate(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(new Date(value).getTime());
}

function validateFleetIdentity({ runId, matrixId, assignmentsHash }) {
  if (!SAFE_ID.test(runId ?? '')) throw new Error('fleet runId is invalid');
  if (!SAFE_ID.test(matrixId ?? '')) throw new Error('fleet matrixId is invalid');
  if (typeof assignmentsHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(assignmentsHash)) {
    throw new Error('fleet assignmentsHash is invalid');
  }
}

function validateFleetScenarios(scenarios) {
  if (!Array.isArray(scenarios) || scenarios.length > 10_000) {
    throw new Error('fleet scenarios must contain no more than 10000 entries');
  }
  const ids = new Set();
  const ordinals = new Set();
  for (const scenario of scenarios) {
    if (!SAFE_ID.test(scenario?.scenarioId ?? '') || ids.has(scenario.scenarioId)) {
      throw new Error('fleet scenarios contain an invalid or duplicate scenarioId');
    }
    if (!SAFE_ID.test(scenario?.deviceId ?? '')) throw new Error('fleet scenario deviceId is invalid');
    if (!Number.isSafeInteger(scenario?.ordinal) || scenario.ordinal < 0 || ordinals.has(scenario.ordinal)) {
      throw new Error('fleet scenarios contain an invalid or duplicate ordinal');
    }
    ids.add(scenario.scenarioId);
    ordinals.add(scenario.ordinal);
  }
}

function validateFleetOutcome(outcome, scenario) {
  if (!outcome || outcome.scenarioId !== scenario.scenarioId || outcome.deviceId !== scenario.deviceId
    || !FLEET_OUTCOME_STATUSES.has(outcome.status) || !validDate(outcome.startedAt) || !validDate(outcome.completedAt)
    || !Array.isArray(outcome.actionRefs) || outcome.actionRefs.length > 32) {
    throw new Error('execution state store contains an invalid fleet outcome');
  }
  if (outcome.reason !== null && outcome.reason !== undefined && !SAFE_ID.test(outcome.reason)) {
    throw new Error('execution state store contains an invalid fleet outcome reason');
  }
}

function validateFleetRun(run) {
  validateFleetIdentity(run ?? {});
  if (!['active', 'completed', 'stopped', 'revoked'].includes(run.status) || !validDate(run.startedAt)
    || (run.status === 'active' ? run.completedAt !== null : !validDate(run.completedAt)) || !validDate(run.updatedAt)) {
    throw new Error('execution state store contains invalid fleet run metadata');
  }
  validateFleetScenarios(run.scenarios);
  for (const scenario of run.scenarios) {
    if (!['pending', 'executing', 'completed'].includes(scenario.phase)) {
      throw new Error('execution state store contains an invalid fleet scenario phase');
    }
    if (scenario.phase === 'executing' && (!validDate(scenario.claimedAt) || scenario.outcome !== null)) {
      throw new Error('execution state store contains an invalid executing fleet scenario');
    }
    if (scenario.phase === 'pending' && (scenario.claimedAt !== null || scenario.outcome !== null)) {
      throw new Error('execution state store contains an invalid pending fleet scenario');
    }
    if (scenario.phase === 'completed') validateFleetOutcome(scenario.outcome, scenario);
  }
  if (run.status !== 'active' && run.scenarios.some((scenario) => scenario.phase !== 'completed')) {
    throw new Error('execution state store contains an incomplete terminal fleet run');
  }
}

function validateReservation({ delegateId, min, max }) {
  if (typeof delegateId !== 'string' || !delegateId.trim()) throw new Error('delegateId is required');
  if (!Number.isSafeInteger(min) || min < 0) throw new Error('action index minimum must be a non-negative safe integer');
  if (!Number.isSafeInteger(max) || max < min) throw new Error('action index maximum must be a safe integer at or above the minimum');
}

function parseState(content) {
  let state;
  try {
    state = JSON.parse(content);
  } catch {
    throw new Error('execution state store contains invalid JSON');
  }
  if (state?.type !== STATE_TYPE || state.version !== 1 || !Array.isArray(state.delegates) || !Array.isArray(state.consumed)) {
    throw new Error('execution state store has an unsupported format');
  }

  const delegates = new Set();
  for (const entry of state.delegates) {
    if (typeof entry?.delegateId !== 'string' || !entry.delegateId || delegates.has(entry.delegateId)) {
      throw new Error('execution state store contains an invalid or duplicate delegate id');
    }
    if (!Number.isSafeInteger(entry.lastAllocated) || entry.lastAllocated < 0) {
      throw new Error('execution state store contains an invalid allocated index');
    }
    delegates.add(entry.delegateId);
  }

  const consumed = new Set();
  for (const entry of state.consumed) {
    if (typeof entry?.key !== 'string' || !entry.key || consumed.has(entry.key)) {
      throw new Error('execution state store contains an invalid or duplicate consumption key');
    }
    consumed.add(entry.key);
  }
  if (state.personas === undefined) state.personas = [];
  if (!Array.isArray(state.personas)) throw new Error('execution state store contains invalid persona state');
  const personas = new Set();
  for (const entry of state.personas) {
    const key = [entry?.campaignId, entry?.deviceId, entry?.personaId, entry?.seedHash].join('\u0000');
    if (!entry?.campaignId || !entry?.deviceId || !entry?.personaId || !entry?.seedHash || personas.has(key)) {
      throw new Error('execution state store contains invalid or duplicate persona state');
    }
    if (!Number.isSafeInteger(entry.sequence) || entry.sequence < 0 || !Number.isFinite(new Date(entry.previousAt).getTime())) {
      throw new Error('execution state store contains an invalid persona position');
    }
    if (!['ready', 'executing'].includes(entry.phase)) {
      throw new Error('execution state store contains an invalid persona phase');
    }
    if (entry.phase === 'executing' && (!entry.pending || entry.pending.sequence !== entry.sequence)) {
      throw new Error('execution state store contains an invalid pending persona step');
    }
    personas.add(key);
  }
  if (state.fleetRuns === undefined) state.fleetRuns = [];
  if (!Array.isArray(state.fleetRuns)) throw new Error('execution state store contains invalid fleet runs');
  const fleetRunIds = new Set();
  for (const run of state.fleetRuns) {
    validateFleetRun(run);
    if (fleetRunIds.has(run.runId)) throw new Error('execution state store contains a duplicate fleet runId');
    fleetRunIds.add(run.runId);
  }
  return state;
}

function validatePersonaIdentity(identity) {
  for (const field of ['campaignId', 'deviceId', 'personaId', 'seedHash']) {
    if (typeof identity?.[field] !== 'string' || !identity[field]) throw new Error(`${field} is required`);
  }
}

function samePersona(entry, identity) {
  return entry.campaignId === identity.campaignId
    && entry.deviceId === identity.deviceId
    && entry.personaId === identity.personaId
    && entry.seedHash === identity.seedHash;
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

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

export class FileTransactionalExecutionStore {
  constructor({ path, lockTimeoutMs = 10_000, staleLockMs = 60_000 }) {
    if (!path?.trim()) throw new Error('execution state store path is required');
    if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs <= 0) throw new Error('lockTimeoutMs must be a positive safe integer');
    if (!Number.isSafeInteger(staleLockMs) || staleLockMs <= 0) throw new Error('staleLockMs must be a positive safe integer');
    this.path = resolve(path);
    this.lockPath = `${this.path}.lock`;
    this.lockOwnerPath = `${this.lockPath}/owner.json`;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  async reserve(request) {
    validateReservation(request);
    return this.#transact((state) => {
      const entry = state.delegates.find((item) => item.delegateId === request.delegateId);
      const actionIndex = entry === undefined
        ? request.min
        : Math.max(request.min, entry.lastAllocated + 1);
      if (actionIndex > request.max) return { value: null, changed: false };

      const updatedAt = new Date().toISOString();
      if (entry) {
        entry.lastAllocated = actionIndex;
        entry.updatedAt = updatedAt;
      } else {
        state.delegates.push({ delegateId: request.delegateId, lastAllocated: actionIndex, updatedAt });
      }
      return { value: actionIndex, changed: true };
    });
  }

  async consume(key) {
    if (typeof key !== 'string' || !key) throw new Error('consumption key is required');
    return this.#transact((state) => {
      if (state.consumed.some((entry) => entry.key === key)) return { value: false, changed: false };
      state.consumed.push({ key, consumedAt: new Date().toISOString() });
      return { value: true, changed: true };
    });
  }

  async loadPersonaState({ campaignId, deviceId, personaId, seedHash, startedAt }) {
    const identity = { campaignId, deviceId, personaId, seedHash };
    validatePersonaIdentity(identity);
    const startedTime = new Date(startedAt).getTime();
    if (!Number.isFinite(startedTime)) throw new Error('startedAt must be a valid date');
    return this.#transact((state) => {
      let entry = state.personas.find((item) => samePersona(item, identity));
      let changed = false;
      if (!entry) {
        entry = {
          ...identity,
          sequence: 0,
          previousAt: new Date(startedTime).toISOString(),
          phase: 'ready',
          pending: null,
          lastOutcome: null,
          updatedAt: new Date().toISOString(),
        };
        state.personas.push(entry);
        changed = true;
      }
      return { value: structuredClone(entry), changed };
    });
  }

  async claimPersonaStep({ campaignId, deviceId, personaId, seedHash, sequence, schedule, claimedAt }) {
    const identity = { campaignId, deviceId, personaId, seedHash };
    validatePersonaIdentity(identity);
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('persona sequence must be a non-negative safe integer');
    if (schedule?.sequence !== sequence || !Number.isFinite(new Date(schedule?.scheduledAt).getTime())) {
      throw new Error('persona schedule does not match the claimed sequence');
    }
    const claimedTime = new Date(claimedAt).getTime();
    if (!Number.isFinite(claimedTime)) throw new Error('claimedAt must be a valid date');
    return this.#transact((state) => {
      const entry = state.personas.find((item) => samePersona(item, identity));
      if (!entry) throw new Error('persona state has not been initialized');
      if (entry.phase !== 'ready' || entry.sequence !== sequence) {
        return { value: { claimed: false, state: structuredClone(entry) }, changed: false };
      }
      entry.phase = 'executing';
      entry.pending = {
        sequence,
        scheduledAt: new Date(schedule.scheduledAt).toISOString(),
        claimedAt: new Date(claimedTime).toISOString(),
      };
      entry.updatedAt = new Date().toISOString();
      return { value: { claimed: true, state: structuredClone(entry) }, changed: true };
    });
  }

  async completePersonaStep({ campaignId, deviceId, personaId, seedHash, sequence, completedAt, outcome }) {
    const identity = { campaignId, deviceId, personaId, seedHash };
    validatePersonaIdentity(identity);
    const completedTime = new Date(completedAt).getTime();
    if (!Number.isFinite(completedTime)) throw new Error('completedAt must be a valid date');
    return this.#transact((state) => {
      const entry = state.personas.find((item) => samePersona(item, identity));
      if (!entry || entry.phase !== 'executing' || entry.sequence !== sequence || entry.pending?.sequence !== sequence) {
        throw new Error('persona step is not the active claimed step');
      }
      entry.sequence += 1;
      entry.previousAt = new Date(completedTime).toISOString();
      entry.phase = 'ready';
      entry.pending = null;
      entry.lastOutcome = outcome ? structuredClone(outcome) : null;
      entry.updatedAt = new Date().toISOString();
      return { value: structuredClone(entry), changed: true };
    });
  }

  async resolvePersonaStep({ campaignId, deviceId, personaId, seedHash, resolution, resolvedAt }) {
    const identity = { campaignId, deviceId, personaId, seedHash };
    validatePersonaIdentity(identity);
    if (!['retry', 'advance'].includes(resolution)) throw new Error('persona resolution must be retry or advance');
    const resolvedTime = new Date(resolvedAt).getTime();
    if (!Number.isFinite(resolvedTime)) throw new Error('resolvedAt must be a valid date');
    return this.#transact((state) => {
      const entry = state.personas.find((item) => samePersona(item, identity));
      if (!entry || entry.phase !== 'executing') throw new Error('persona has no unresolved step');
      const unresolved = structuredClone(entry.pending);
      if (resolution === 'advance') {
        entry.sequence += 1;
        entry.previousAt = new Date(resolvedTime).toISOString();
      }
      entry.phase = 'ready';
      entry.pending = null;
      entry.lastOutcome = {
        status: resolution === 'advance' ? 'operator_accepted' : 'operator_retry',
        unresolved,
        resolvedAt: new Date(resolvedTime).toISOString(),
      };
      entry.updatedAt = new Date().toISOString();
      return { value: structuredClone(entry), changed: true };
    });
  }

  async loadFleetRun({ runId, matrixId, assignmentsHash, scenarios, startedAt }) {
    validateFleetIdentity({ runId, matrixId, assignmentsHash });
    validateFleetScenarios(scenarios);
    if (!validDate(startedAt)) throw new Error('fleet startedAt must be a valid date');
    return this.#transact((state) => {
      let run = state.fleetRuns.find((entry) => entry.runId === runId);
      let changed = false;
      if (!run) {
        const at = new Date(startedAt).toISOString();
        run = {
          runId,
          matrixId,
          assignmentsHash,
          status: 'active',
          startedAt: at,
          completedAt: null,
          updatedAt: at,
          scenarios: scenarios.map(({ scenarioId, deviceId, ordinal }) => ({
            scenarioId,
            deviceId,
            ordinal,
            phase: 'pending',
            claimedAt: null,
            outcome: null,
          })),
        };
        state.fleetRuns.push(run);
        changed = true;
      } else {
        const expected = scenarios.map(({ scenarioId, deviceId, ordinal }) => ({ scenarioId, deviceId, ordinal }));
        const actual = run.scenarios.map(({ scenarioId, deviceId, ordinal }) => ({ scenarioId, deviceId, ordinal }));
        if (run.matrixId !== matrixId || run.assignmentsHash !== assignmentsHash || JSON.stringify(actual) !== JSON.stringify(expected)) {
          throw new Error('fleet run assignments do not match durable state');
        }
      }
      return { value: structuredClone(run), changed };
    });
  }

  async getFleetRun(runId) {
    if (!SAFE_ID.test(runId ?? '')) throw new Error('fleet runId is invalid');
    return this.#transact((state) => {
      const run = state.fleetRuns.find((entry) => entry.runId === runId);
      return { value: run ? structuredClone(run) : null, changed: false };
    });
  }

  async listFleetRuns() {
    return this.#transact((state) => ({
      value: state.fleetRuns.map((run) => structuredClone(run)),
      changed: false,
    }));
  }

  async claimFleetScenario({ runId, scenarioId, claimedAt }) {
    if (!SAFE_ID.test(runId ?? '') || !SAFE_ID.test(scenarioId ?? '')) throw new Error('fleet claim identity is invalid');
    if (!validDate(claimedAt)) throw new Error('fleet claimedAt must be a valid date');
    return this.#transact((state) => {
      const run = state.fleetRuns.find((entry) => entry.runId === runId);
      if (!run || run.status !== 'active') throw new Error('fleet run is not active');
      const scenario = run.scenarios.find((entry) => entry.scenarioId === scenarioId);
      if (!scenario) throw new Error('fleet scenario is not part of the run');
      if (scenario.phase !== 'pending') {
        return { value: { claimed: false, scenario: structuredClone(scenario) }, changed: false };
      }
      scenario.phase = 'executing';
      scenario.claimedAt = new Date(claimedAt).toISOString();
      run.updatedAt = scenario.claimedAt;
      return { value: { claimed: true, scenario: structuredClone(scenario) }, changed: true };
    });
  }

  async completeFleetScenario({ runId, outcome, allowPending = false }) {
    if (!SAFE_ID.test(runId ?? '')) throw new Error('fleet runId is invalid');
    return this.#transact((state) => {
      const run = state.fleetRuns.find((entry) => entry.runId === runId);
      if (!run || run.status !== 'active') throw new Error('fleet run is not active');
      const scenario = run.scenarios.find((entry) => entry.scenarioId === outcome?.scenarioId);
      if (!scenario) throw new Error('fleet scenario is not part of the run');
      validateFleetOutcome(outcome, scenario);
      if (scenario.phase === 'completed') {
        return { value: { completed: false, scenario: structuredClone(scenario) }, changed: false };
      }
      if (scenario.phase !== 'executing' && !(allowPending && scenario.phase === 'pending' && outcome.status === 'skipped')) {
        throw new Error('fleet scenario is not claimed for completion');
      }
      scenario.phase = 'completed';
      scenario.outcome = structuredClone(outcome);
      run.updatedAt = new Date(outcome.completedAt).toISOString();
      return { value: { completed: true, scenario: structuredClone(scenario) }, changed: true };
    });
  }

  async resolveFleetScenario({ runId, scenarioId, resolution, resolvedAt }) {
    if (!SAFE_ID.test(runId ?? '') || !SAFE_ID.test(scenarioId ?? '')) throw new Error('fleet recovery identity is invalid');
    if (!['retry', 'advance'].includes(resolution)) throw new Error('fleet resolution must be retry or advance');
    if (!validDate(resolvedAt)) throw new Error('fleet resolvedAt must be a valid date');
    return this.#transact((state) => {
      const run = state.fleetRuns.find((entry) => entry.runId === runId);
      if (!run || run.status !== 'active') throw new Error('fleet run is not active');
      const scenario = run.scenarios.find((entry) => entry.scenarioId === scenarioId);
      if (!scenario || scenario.phase !== 'executing') throw new Error('fleet scenario does not require recovery');
      const at = new Date(resolvedAt).toISOString();
      if (resolution === 'retry') {
        scenario.phase = 'pending';
        scenario.claimedAt = null;
      } else {
        scenario.phase = 'completed';
        scenario.outcome = {
          scenarioId: scenario.scenarioId,
          deviceId: scenario.deviceId,
          status: 'indeterminate',
          reason: 'operator_advanced_after_interruption',
          startedAt: scenario.claimedAt,
          completedAt: at,
          actionRefs: [],
        };
      }
      run.updatedAt = at;
      return { value: structuredClone(scenario), changed: true };
    });
  }

  async completeFleetRun({ runId, status, completedAt }) {
    if (!SAFE_ID.test(runId ?? '')) throw new Error('fleet runId is invalid');
    if (!['completed', 'stopped', 'revoked'].includes(status)) throw new Error('fleet terminal status is invalid');
    if (!validDate(completedAt)) throw new Error('fleet completedAt must be a valid date');
    return this.#transact((state) => {
      const run = state.fleetRuns.find((entry) => entry.runId === runId);
      if (!run) throw new Error('fleet run does not exist');
      if (run.status !== 'active') return { value: structuredClone(run), changed: false };
      if (run.scenarios.some((scenario) => scenario.phase !== 'completed')) {
        throw new Error('fleet run cannot complete with unfinished scenarios');
      }
      run.status = status;
      run.completedAt = new Date(completedAt).toISOString();
      run.updatedAt = run.completedAt;
      return { value: structuredClone(run), changed: true };
    });
  }

  async #transact(operation) {
    const lock = await this.#acquireLock();
    try {
      const state = await this.#read();
      const result = operation(state);
      if (result.changed) await this.#write(state);
      return result.value;
    } finally {
      await this.#releaseLock(lock);
    }
  }

  async #read() {
    let content;
    try {
      content = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState();
      throw error;
    }
    return parseState(content);
  }

  async #write(state) {
    const temporaryPath = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temporaryPath, this.path);
    } finally {
      await handle?.close().catch(() => {});
      await unlink(temporaryPath).catch((error) => {
        if (error?.code !== 'ENOENT') throw error;
      });
    }
  }

  async #acquireLock() {
    await mkdir(dirname(this.path), { recursive: true });
    const startedAt = Date.now();
    const owner = { pid: process.pid, token: randomUUID(), createdAt: new Date().toISOString() };

    while (true) {
      try {
        await mkdir(this.lockPath);
        try {
          const handle = await open(this.lockOwnerPath, 'wx', 0o600);
          try {
            await handle.writeFile(`${JSON.stringify(owner)}\n`, 'utf8');
            await handle.sync();
          } finally {
            await handle.close();
          }
          return owner;
        } catch (error) {
          await rmdir(this.lockPath).catch(() => {});
          throw error;
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        await this.#removeStaleLock();
        if (Date.now() - startedAt >= this.lockTimeoutMs) {
          throw new Error(`timed out waiting for execution state lock: ${this.lockPath}`);
        }
        await delay(5 + Math.floor(Math.random() * 20));
      }
    }
  }

  async #removeStaleLock() {
    let lockStat;
    try {
      lockStat = await stat(this.lockPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (Date.now() - lockStat.mtimeMs < this.staleLockMs) return;

    let owner = null;
    try {
      owner = JSON.parse(await readFile(this.lockOwnerPath, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    if (owner && processIsAlive(owner.pid)) return;

    await unlink(this.lockOwnerPath).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
    await rmdir(this.lockPath).catch((error) => {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') throw error;
    });
  }

  async #releaseLock(owner) {
    let persistedOwner;
    try {
      persistedOwner = JSON.parse(await readFile(this.lockOwnerPath, 'utf8'));
    } catch (error) {
      throw new Error(`execution state lock ownership could not be verified: ${error.message}`);
    }
    if (persistedOwner?.token !== owner.token || persistedOwner?.pid !== owner.pid) {
      throw new Error('execution state lock ownership changed before release');
    }
    await unlink(this.lockOwnerPath);
    await rmdir(this.lockPath);
  }
}
