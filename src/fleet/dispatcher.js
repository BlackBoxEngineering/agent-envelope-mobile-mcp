import { contentHash } from 'agent-envelope-sdk';

const ASSIGNMENTS_TYPE = 'agentenvelope.mobileCoverageAssignments';
const REPORT_TYPE = 'agentenvelope.mobileFleetRunReport';
const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;
const SAFE_BUNDLE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}){3}$/;
const OUTCOME_STATUSES = new Set(['passed', 'failed', 'indeterminate', 'skipped']);

function isoTime(value, label) {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) throw new Error(`${label} must be a valid date`);
  return new Date(time).toISOString();
}

function normalizeWorkers(workers) {
  const entries = workers instanceof Map ? [...workers.entries()] : Object.entries(workers ?? {});
  if (!entries.length) throw new Error('at least one fleet worker is required');
  const result = new Map();
  for (const [deviceId, worker] of entries) {
    if (!SAFE_ID.test(deviceId)) throw new Error(`fleet worker device id is invalid: ${deviceId}`);
    if (!worker || typeof worker.executeScenario !== 'function') {
      throw new Error(`fleet worker must implement executeScenario: ${deviceId}`);
    }
    for (const method of ['pause', 'resume', 'revoke']) {
      if (worker[method] !== undefined && typeof worker[method] !== 'function') {
        throw new Error(`fleet worker ${method} must be a function: ${deviceId}`);
      }
    }
    result.set(deviceId, worker);
  }
  return result;
}

function validateAssignments(assignments, workers) {
  if (assignments?.type !== ASSIGNMENTS_TYPE || assignments.version !== 1 || !Array.isArray(assignments.assignments)) {
    throw new Error('coverage assignments have an unsupported format');
  }
  if (!SAFE_ID.test(assignments.matrixId ?? '')) throw new Error('coverage assignments matrixId is invalid');
  if (assignments.deviceCount !== assignments.assignments.length) {
    throw new Error('coverage assignments device count does not match');
  }
  const deviceIds = new Set();
  const scenarioIds = new Set();
  let scenarioCount = 0;
  const checked = assignments.assignments.map((assignment) => {
    if (!SAFE_ID.test(assignment?.deviceId ?? '') || deviceIds.has(assignment.deviceId)) {
      throw new Error(`coverage assignments contain an invalid or duplicate device id: ${assignment?.deviceId}`);
    }
    if (!workers.has(assignment.deviceId)) throw new Error(`fleet worker is missing: ${assignment.deviceId}`);
    if (!Array.isArray(assignment.scenarios)) throw new Error(`coverage assignment scenarios are invalid: ${assignment.deviceId}`);
    deviceIds.add(assignment.deviceId);
    const scenarios = assignment.scenarios.map((scenario) => {
      if (scenario?.type !== 'agentenvelope.mobileCoverageScenario' || scenario.version !== 1) {
        throw new Error(`coverage assignments contain an unsupported scenario: ${scenario?.scenarioId}`);
      }
      if (!SAFE_ID.test(scenario.scenarioId ?? '') || scenarioIds.has(scenario.scenarioId)) {
        throw new Error(`coverage assignments contain an invalid or duplicate scenario id: ${scenario?.scenarioId}`);
      }
      if (scenario.supportStatus !== 'executable') {
        throw new Error(`fleet dispatch refuses a non-executable scenario: ${scenario.scenarioId}`);
      }
      scenarioIds.add(scenario.scenarioId);
      scenarioCount += 1;
      return structuredClone(scenario);
    });
    return { deviceId: assignment.deviceId, scenarios };
  });
  if (assignments.assignedScenarioCount !== scenarioCount) {
    throw new Error('coverage assignments scenario count does not match');
  }
  return checked;
}

function safeErrorCode(error) {
  return typeof error?.code === 'string' && /^[a-zA-Z0-9_.:-]{1,64}$/.test(error.code)
    ? error.code
    : 'worker_error';
}

function normalizePlannerReference(planner) {
  if (planner === undefined || planner === null) return null;
  if (!planner || typeof planner !== 'object' || Array.isArray(planner)
    || !SAFE_ID.test(planner.provider ?? '')
    || (planner.modelId !== null && planner.modelId !== undefined && !/^[a-zA-Z0-9_.:/-]{1,128}$/.test(planner.modelId))
    || typeof planner.fallback !== 'boolean'
    || (planner.fallbackReason !== null && planner.fallbackReason !== undefined && !SAFE_ID.test(planner.fallbackReason))
    || (planner.latencyMs !== null && planner.latencyMs !== undefined
      && (!Number.isSafeInteger(planner.latencyMs) || planner.latencyMs < 0))) {
    throw Object.assign(new Error('fleet worker returned an invalid planner reference'), { code: 'invalid_worker_result' });
  }
  return {
    provider: planner.provider,
    modelId: planner.modelId ?? null,
    fallback: planner.fallback,
    fallbackReason: planner.fallbackReason ?? null,
    latencyMs: planner.latencyMs ?? null,
  };
}

function normalizeWorkerResult(result) {
  if (!result || !OUTCOME_STATUSES.has(result.status) || result.status === 'skipped') {
    throw Object.assign(new Error('fleet worker returned an invalid result'), { code: 'invalid_worker_result' });
  }
  const actionRefs = result.actionRefs ?? [];
  if (!Array.isArray(actionRefs) || actionRefs.length > 32) {
    throw Object.assign(new Error('fleet worker returned invalid action references'), { code: 'invalid_worker_result' });
  }
  const checkedRefs = actionRefs.map((reference) => {
    const checked = {};
    for (const field of ['operation', 'recordId', 'evidenceId', 'findingId', 'artifactBundleRef']) {
      const value = reference?.[field];
      if (value !== undefined && value !== null) {
        if (typeof value !== 'string' || value.length > 256
          || (field === 'artifactBundleRef' && !SAFE_BUNDLE_REF.test(value))) {
          throw Object.assign(new Error('fleet worker returned an invalid action reference'), { code: 'invalid_worker_result' });
        }
        checked[field] = value;
      }
    }
    if (reference?.timing !== undefined) {
      const timing = reference.timing;
      if (!timing || typeof timing !== 'object'
        || !Number.isFinite(new Date(timing.scheduledAt).getTime())
        || !Number.isSafeInteger(timing.sampledDelayMs)
        || timing.sampledDelayMs < 0
        || (timing.observedDelayFromScheduleMs !== null && !Number.isFinite(timing.observedDelayFromScheduleMs))
        || (timing.scheduleBound !== null && typeof timing.scheduleBound !== 'boolean')
        || (timing.dispatchWithinCapabilityWindow !== null && typeof timing.dispatchWithinCapabilityWindow !== 'boolean')) {
        throw Object.assign(new Error('fleet worker returned an invalid timing reference'), { code: 'invalid_worker_result' });
      }
      checked.timing = {
        scheduledAt: new Date(timing.scheduledAt).toISOString(),
        sampledDelayMs: timing.sampledDelayMs,
        observedDelayFromScheduleMs: timing.observedDelayFromScheduleMs,
        scheduleBound: timing.scheduleBound,
        dispatchWithinCapabilityWindow: timing.dispatchWithinCapabilityWindow,
      };
    }
    return checked;
  });
  return {
    status: result.status,
    reason: typeof result.reason === 'string' && SAFE_ID.test(result.reason) ? result.reason : null,
    planner: normalizePlannerReference(result.planner),
    actionRefs: checkedRefs,
  };
}

function countsFor(outcomes) {
  const counts = { passed: 0, failed: 0, indeterminate: 0, skipped: 0 };
  for (const outcome of outcomes) counts[outcome.status] += 1;
  return counts;
}

function publicOutcome(outcome) {
  const { ordinal: _ordinal, ...result } = outcome;
  return result;
}

export class FleetDispatcher {
  constructor({ workers, clock = () => Date.now(), runStore = null }) {
    if (typeof clock !== 'function') throw new Error('fleet clock is required');
    if (runStore !== null && (!runStore
      || typeof runStore.loadFleetRun !== 'function'
      || typeof runStore.claimFleetScenario !== 'function'
      || typeof runStore.completeFleetScenario !== 'function'
      || typeof runStore.resolveFleetScenario !== 'function'
      || typeof runStore.completeFleetRun !== 'function')) {
      throw new Error('fleet run store is invalid');
    }
    this.workers = normalizeWorkers(workers);
    this.clock = clock;
    this.runStore = runStore;
    this.campaignStatus = 'active';
    this.deviceState = new Map([...this.workers.keys()].map((deviceId) => [deviceId, {
      status: 'active',
      reason: null,
      activeScenarioId: null,
      controller: null,
    }]));
    this.waiters = new Set();
    this.running = false;
  }

  pauseCampaign() {
    if (this.campaignStatus === 'revoked') return;
    this.campaignStatus = 'paused';
    for (const [deviceId, worker] of this.workers) worker.pause?.({ deviceId, reason: 'campaign_pause' });
    this.#wake();
  }

  resumeCampaign() {
    if (this.campaignStatus === 'revoked') throw new Error('revoked fleet campaign cannot resume');
    this.campaignStatus = 'active';
    for (const [deviceId, worker] of this.workers) {
      if (this.deviceState.get(deviceId).status === 'active') worker.resume?.({ deviceId });
    }
    this.#wake();
  }

  revokeCampaign() {
    if (this.campaignStatus === 'revoked') return;
    this.campaignStatus = 'revoked';
    for (const [deviceId, worker] of this.workers) {
      worker.revoke?.({ deviceId, reason: 'campaign_revoked' });
      this.deviceState.get(deviceId).controller?.abort('campaign_revoked');
    }
    this.#wake();
  }

  pauseDevice(deviceId, reason = 'operator_pause') {
    const state = this.#device(deviceId);
    if (state.status === 'revoked') return;
    state.status = 'paused';
    state.reason = reason;
    this.workers.get(deviceId).pause?.({ deviceId, reason });
    this.#wake();
  }

  takeOverDevice(deviceId) {
    this.pauseDevice(deviceId, 'operator_takeover');
  }

  resumeDevice(deviceId) {
    const state = this.#device(deviceId);
    if (state.status === 'revoked') throw new Error(`revoked fleet device cannot resume: ${deviceId}`);
    state.status = 'active';
    state.reason = null;
    if (this.campaignStatus === 'active') this.workers.get(deviceId).resume?.({ deviceId });
    this.#wake();
  }

  revokeDevice(deviceId) {
    const state = this.#device(deviceId);
    if (state.status === 'revoked') return;
    state.status = 'revoked';
    state.reason = 'device_revoked';
    this.workers.get(deviceId).revoke?.({ deviceId, reason: 'device_revoked' });
    state.controller?.abort('device_revoked');
    this.#wake();
  }

  getStatus() {
    return {
      campaignStatus: this.campaignStatus,
      running: this.running,
      devices: [...this.deviceState].map(([deviceId, state]) => ({
        deviceId,
        status: state.status,
        reason: state.reason,
        activeScenarioId: state.activeScenarioId,
      })),
    };
  }

  async resolveRecovery({ runId, scenarioId, resolution }) {
    if (!this.runStore) throw new Error('fleet recovery requires a run store');
    return this.runStore.resolveFleetScenario({
      runId,
      scenarioId,
      resolution,
      resolvedAt: isoTime(this.clock(), 'fleet recovery time'),
    });
  }

  async run({ assignments, runId = null, signal = null, onOutcome = null } = {}) {
    if (this.running) throw new Error('fleet dispatcher already has an active run');
    if (signal !== null && typeof signal?.addEventListener !== 'function') throw new Error('fleet signal is invalid');
    if (onOutcome !== null && typeof onOutcome !== 'function') throw new Error('fleet onOutcome must be a function');
    const queues = validateAssignments(assignments, this.workers);
    if (this.runStore && !SAFE_ID.test(runId ?? '')) throw new Error('durable fleet runId is required');
    if (!this.runStore && runId !== null && !SAFE_ID.test(runId)) throw new Error('fleet runId is invalid');
    if (this.campaignStatus === 'revoked') throw new Error('fleet campaign is revoked');
    const ordinal = new Map();
    let nextOrdinal = 0;
    for (const queue of queues) {
      for (const scenario of queue.scenarios) ordinal.set(scenario.scenarioId, nextOrdinal++);
    }
    let startedAt = isoTime(this.clock(), 'fleet start time');
    const outcomes = [];
    let runnableQueues = queues;
    if (this.runStore) {
      const durable = await this.runStore.loadFleetRun({
        runId,
        matrixId: assignments.matrixId,
        assignmentsHash: contentHash({
          matrixId: assignments.matrixId,
          queues: queues.map(({ deviceId, scenarios }) => ({ deviceId, scenarios })),
        }),
        scenarios: queues.flatMap(({ deviceId, scenarios }) => scenarios.map((scenario) => ({
          scenarioId: scenario.scenarioId,
          deviceId,
          ordinal: ordinal.get(scenario.scenarioId),
        }))),
        startedAt,
      });
      startedAt = durable.startedAt;
      for (const scenario of durable.scenarios.filter((item) => item.phase === 'completed')) {
        outcomes.push({ ...structuredClone(scenario.outcome), ordinal: scenario.ordinal });
      }
      if (durable.status !== 'active') {
        outcomes.sort((left, right) => left.ordinal - right.ordinal);
        return this.#report({
          assignments,
          runId,
          status: durable.status,
          startedAt,
          completedAt: durable.completedAt,
          outcomes,
        });
      }
      const recoveryRequired = durable.scenarios
        .filter((scenario) => scenario.phase === 'executing')
        .map(({ scenarioId, deviceId, claimedAt }) => ({ scenarioId, deviceId, claimedAt }));
      if (recoveryRequired.length) {
        outcomes.sort((left, right) => left.ordinal - right.ordinal);
        return {
          ...this.#report({ assignments, runId, status: 'recovery_required', startedAt, completedAt: null, outcomes }),
          recoveryRequired,
        };
      }
      const pending = new Set(durable.scenarios.filter((scenario) => scenario.phase === 'pending').map((scenario) => scenario.scenarioId));
      runnableQueues = queues.map((queue) => ({
        ...queue,
        scenarios: queue.scenarios.filter((scenario) => pending.has(scenario.scenarioId)),
      }));
    }
    const externalAbort = () => {
      for (const state of this.deviceState.values()) state.controller?.abort('run_cancelled');
      this.#wake();
    };
    signal?.addEventListener('abort', externalAbort, { once: true });
    this.running = true;
    try {
      await Promise.all(runnableQueues.map((queue) => this.#runDeviceQueue({
        ...queue,
        runId,
        signal,
        outcomes,
        ordinal,
        onOutcome,
      })));
      outcomes.sort((left, right) => left.ordinal - right.ordinal);
      const completedAt = isoTime(this.clock(), 'fleet completion time');
      const status = this.campaignStatus === 'revoked'
        ? 'revoked'
        : signal?.aborted ? 'stopped' : 'completed';
      if (this.runStore) await this.runStore.completeFleetRun({ runId, status, completedAt });
      return this.#report({ assignments, runId, status, startedAt, completedAt, outcomes });
    } finally {
      this.running = false;
      signal?.removeEventListener('abort', externalAbort);
      for (const state of this.deviceState.values()) {
        state.activeScenarioId = null;
        state.controller = null;
      }
    }
  }

  #report({ assignments, runId, status, startedAt, completedAt, outcomes }) {
    return {
      type: REPORT_TYPE,
      version: 1,
      ...(runId === null ? {} : { runId }),
      matrixId: assignments.matrixId,
      status,
      startedAt,
      completedAt,
      deviceCount: assignments.deviceCount,
      assignedScenarioCount: assignments.assignedScenarioCount,
      outcomeCounts: countsFor(outcomes),
      outcomes: outcomes.map(publicOutcome),
    };
  }

  async #runDeviceQueue({ deviceId, scenarios, runId, signal, outcomes, ordinal, onOutcome }) {
    const worker = this.workers.get(deviceId);
    for (let index = 0; index < scenarios.length; index += 1) {
      const scenario = scenarios[index];
      const admission = await this.#waitUntilRunnable(deviceId, signal);
      if (!admission.runnable) {
        const remaining = scenarios.slice(index);
        for (const item of remaining) {
          const outcome = this.#skippedOutcome({
            deviceId,
            scenario: item,
            ordinal: ordinal.get(item.scenarioId),
            reason: admission.reason,
          });
          if (this.runStore) await this.runStore.completeFleetScenario({ runId, outcome: publicOutcome(outcome), allowPending: true });
          outcomes.push(outcome);
          if (onOutcome) await onOutcome(structuredClone(publicOutcome(outcome)));
        }
        return;
      }

      const state = this.deviceState.get(deviceId);
      const controller = new AbortController();
      state.activeScenarioId = scenario.scenarioId;
      state.controller = controller;
      const startedAt = isoTime(this.clock(), 'scenario start time');
      if (this.runStore) {
        const claim = await this.runStore.claimFleetScenario({ runId, scenarioId: scenario.scenarioId, claimedAt: startedAt });
        if (!claim.claimed) throw new Error(`fleet scenario could not be claimed: ${scenario.scenarioId}`);
      }
      let outcome;
      try {
        const result = normalizeWorkerResult(await worker.executeScenario({
          deviceId,
          scenario: structuredClone(scenario),
          signal: controller.signal,
        }));
        outcome = {
          scenarioId: scenario.scenarioId,
          deviceId,
          status: result.status,
          reason: result.reason,
          startedAt,
          completedAt: isoTime(this.clock(), 'scenario completion time'),
          planner: result.planner,
          actionRefs: result.actionRefs,
          ordinal: ordinal.get(scenario.scenarioId),
        };
      } catch (error) {
        outcome = {
          scenarioId: scenario.scenarioId,
          deviceId,
          status: 'indeterminate',
          reason: controller.signal.aborted
            ? (controller.signal.reason === 'device_revoked' ? 'device_revoked' : controller.signal.reason === 'campaign_revoked' ? 'campaign_revoked' : 'run_cancelled')
            : safeErrorCode(error),
          startedAt,
          completedAt: isoTime(this.clock(), 'scenario completion time'),
          planner: null,
          actionRefs: [],
          ordinal: ordinal.get(scenario.scenarioId),
        };
      } finally {
        state.activeScenarioId = null;
        state.controller = null;
      }
      if (this.runStore) await this.runStore.completeFleetScenario({ runId, outcome: publicOutcome(outcome) });
      outcomes.push(outcome);
      if (onOutcome) await onOutcome(structuredClone(publicOutcome(outcome)));
    }
  }

  #skippedOutcome({ deviceId, scenario, ordinal, reason }) {
    const at = isoTime(this.clock(), 'scenario skip time');
    return {
      scenarioId: scenario.scenarioId,
      deviceId,
      status: 'skipped',
      reason,
      startedAt: at,
      completedAt: at,
      planner: null,
      actionRefs: [],
      ordinal,
    };
  }

  async #waitUntilRunnable(deviceId, signal) {
    while (true) {
      const device = this.#device(deviceId);
      if (signal?.aborted) return { runnable: false, reason: 'run_cancelled' };
      if (this.campaignStatus === 'revoked') return { runnable: false, reason: 'campaign_revoked' };
      if (device.status === 'revoked') return { runnable: false, reason: 'device_revoked' };
      if (this.campaignStatus === 'active' && device.status === 'active') return { runnable: true, reason: null };
      await new Promise((resolve) => this.waiters.add(resolve));
    }
  }

  #device(deviceId) {
    const state = this.deviceState.get(deviceId);
    if (!state) throw new Error(`unknown fleet device: ${deviceId}`);
    return state;
  }

  #wake() {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const resolve of waiters) resolve();
  }
}
