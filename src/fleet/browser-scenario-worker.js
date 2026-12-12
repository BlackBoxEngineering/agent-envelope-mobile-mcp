const REQUIRED_SELECTIONS = ['build', 'deviceProfile', 'persona', 'destination', 'network', 'vpnExit', 'gnss', 'environment'];
const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;

function delay(milliseconds, signal) {
  if (signal?.aborted || milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function idSet(values, label) {
  if (!Array.isArray(values) || !values.length || values.some((value) => !SAFE_ID.test(value))) {
    throw new Error(`${label} must contain at least one valid id`);
  }
  return new Set(values);
}

function actionReference(result) {
  const reference = {
    operation: result.operation,
    recordId: result.recordId,
    evidenceId: result.evidence?.evidenceId ?? null,
    findingId: result.finding?.findingId ?? null,
    artifactBundleRef: result.evidence?.artifactBundle?.bundleRef ?? null,
  };
  if (result.timing) {
    reference.timing = {
      scheduledAt: result.timing.scheduledAt,
      sampledDelayMs: result.timing.sampledDelayMs,
      observedDelayFromScheduleMs: result.evidence?.timing?.observedDelayFromScheduleMs ?? null,
      scheduleBound: result.evidence?.timing?.scheduleBound ?? null,
      dispatchWithinCapabilityWindow: result.evidence?.timing?.gatewayDispatchWithinCapabilityWindow ?? null,
    };
  }
  return reference;
}

function resultStatus(result) {
  if (result.passed) return 'passed';
  if (!result.evidence || result.finding?.classification === 'observation_unavailable') return 'indeterminate';
  return 'failed';
}

function aggregateStatus(results) {
  const statuses = results.map(resultStatus);
  if (statuses.includes('indeterminate')) return 'indeterminate';
  if (statuses.includes('failed')) return 'failed';
  return 'passed';
}

function abortIfNeeded(signal) {
  if (!signal?.aborted) return;
  throw Object.assign(new Error('fleet scenario was aborted'), { code: 'scenario_aborted' });
}

export class GovernedBrowserScenarioWorker {
  constructor({
    gateway,
    buildIds = ['candidate-build'],
    deviceProfileIds = ['android-api-35-medium'],
    personaIds = [
      'routine-commuter-v1',
      'field-worker-v1',
      'social-user-v1',
      'low-engagement-user-v1',
      'accessibility-slow-input-v1',
    ],
    gnssIds = ['lab-origin'],
    environmentIds = ['baseline'],
    personaProfiles = {},
    scheduler = null,
    planner = null,
    observationProfileId = 'ui-state-v1',
    sleep = delay,
    clock = () => Date.now(),
  }) {
    if (!gateway
      || typeof gateway.openDestination !== 'function'
      || typeof gateway.connectNetwork !== 'function'
      || typeof gateway.setVpn !== 'function'
      || typeof gateway.assignDevice !== 'function'
      || typeof gateway.pauseDevice !== 'function'
      || typeof gateway.resumeDevice !== 'function'
      || typeof gateway.revokeDevice !== 'function') {
      throw new Error('governed mobile gateway is required');
    }
    this.gateway = gateway;
    if (typeof sleep !== 'function' || typeof clock !== 'function') throw new Error('browser scenario timing dependencies are invalid');
    if (scheduler !== null && typeof scheduler?.planNext !== 'function') throw new Error('browser scenario scheduler is invalid');
    if (!personaProfiles || typeof personaProfiles !== 'object' || Array.isArray(personaProfiles)) {
      throw new Error('browser scenario persona profiles are invalid');
    }
    this.personaProfiles = new Map(Object.entries(personaProfiles));
    if (this.personaProfiles.size && !scheduler) throw new Error('browser scenario scheduler is required when persona profiles are configured');
    if (planner !== null && typeof planner?.propose !== 'function') throw new Error('browser scenario planner is invalid');
    if (planner !== null && (!this.personaProfiles.size || typeof gateway.captureState !== 'function')) {
      throw new Error('planned browser scenarios require persona profiles and governed state capture');
    }
    if (!SAFE_ID.test(observationProfileId)) throw new Error('browser scenario observation profile is invalid');
    this.scheduler = scheduler;
    this.planner = planner;
    this.observationProfileId = observationProfileId;
    this.sleep = sleep;
    this.clock = clock;
    this.allowed = {
      build: idSet(buildIds, 'buildIds'),
      deviceProfile: idSet(deviceProfileIds, 'deviceProfileIds'),
      persona: idSet(personaIds, 'personaIds'),
      gnss: idSet(gnssIds, 'gnssIds'),
      environment: idSet(environmentIds, 'environmentIds'),
    };
  }

  pause({ deviceId }) {
    this.gateway.pauseDevice(deviceId);
  }

  resume({ deviceId }) {
    this.gateway.resumeDevice(deviceId);
  }

  revoke({ deviceId }) {
    this.gateway.revokeDevice(deviceId);
  }

  async executeScenario({ deviceId, scenario, signal }) {
    const selection = this.#validateScenario(scenario);
    const personaSeed = `fleet:${scenario.scenarioId}`;
    this.gateway.assignDevice({ deviceId, personaId: selection.persona, personaSeed });
    abortIfNeeded(signal);
    const results = [];
    results.push(await this.gateway.connectNetwork({ deviceId, networkId: selection.network }));
    abortIfNeeded(signal);
    if (resultStatus(results.at(-1)) !== 'passed') return this.#result(results);

    results.push(await this.gateway.setVpn({ deviceId, exitNodeId: selection.vpnExit }));
    abortIfNeeded(signal);
    if (resultStatus(results.at(-1)) !== 'passed') return this.#result(results);

    const personaContext = await this.#personaSchedule({
      deviceId,
      scenarioId: scenario.scenarioId,
      personaId: selection.persona,
      personaSeed,
      signal,
    });
    let plannerResult = null;
    let destinationId = selection.destination;
    if (this.planner) {
      results.push(await this.gateway.captureState({
        deviceId,
        observationProfileId: this.observationProfileId,
      }));
      abortIfNeeded(signal);
      if (resultStatus(results.at(-1)) !== 'passed') return this.#result(results, plannerResult);
      const allowedActions = [{
        intent: 'open_destination',
        resourceIds: [selection.destination],
        expectedState: 'browser_visible',
      }];
      plannerResult = await this.planner.propose({
        profile: personaContext.profile,
        schedule: personaContext.schedule,
        allowedActions,
        uiState: results.at(-1).state,
        recentActions: results.slice(0, -1).map((result) => `${result.operation}:${resultStatus(result)}`),
      });
      destinationId = plannerResult.proposal.resourceId;
      abortIfNeeded(signal);
    }
    results.push(await this.gateway.openDestination({
      deviceId,
      destinationId,
      ...(personaContext?.binding ? { personaSchedule: personaContext.binding } : {}),
    }));
    return this.#result(results, plannerResult);
  }

  #validateScenario(scenario) {
    if (scenario?.supportStatus !== 'executable' || !scenario.selection || typeof scenario.selection !== 'object') {
      throw Object.assign(new Error('browser fleet scenario is not executable'), { code: 'invalid_scenario' });
    }
    const selection = scenario.selection;
    if (Object.keys(selection).length !== REQUIRED_SELECTIONS.length
      || REQUIRED_SELECTIONS.some((name) => !SAFE_ID.test(selection[name] ?? ''))) {
      throw Object.assign(new Error('browser fleet scenario selection is incomplete'), { code: 'invalid_scenario' });
    }
    for (const name of ['build', 'deviceProfile', 'persona', 'gnss', 'environment']) {
      if (!this.allowed[name].has(selection[name])) {
        throw Object.assign(new Error(`browser fleet scenario ${name} is unsupported`), { code: 'unsupported_scenario_condition' });
      }
    }
    return selection;
  }

  #result(results, planner = null) {
    const status = aggregateStatus(results);
    return {
      status,
      reason: status === 'passed' ? null : 'scenario_action_failed',
      planner: planner ? {
        provider: planner.provider,
        modelId: planner.modelId,
        fallback: planner.fallback,
        fallbackReason: planner.fallbackReason ?? null,
        latencyMs: planner.latencyMs ?? null,
      } : null,
      actionRefs: results.map(actionReference),
    };
  }

  async #personaSchedule({ deviceId, scenarioId, personaId, personaSeed, signal }) {
    if (!this.personaProfiles.size) return null;
    const profile = this.personaProfiles.get(personaId);
    if (!profile) throw Object.assign(new Error('browser fleet persona profile is unavailable'), { code: 'persona_profile_unavailable' });
    const previousAt = new Date(this.clock()).toISOString();
    const schedule = this.scheduler.planNext({
      profile,
      seed: personaSeed,
      campaignId: this.gateway.campaignId,
      deviceId,
      sequence: 0,
      previousAt,
      allowedIntents: ['open_destination'],
    });
    const waitMs = Math.max(0, new Date(schedule.scheduledAt).getTime() - this.clock());
    await this.sleep(waitMs, signal);
    abortIfNeeded(signal);
    return {
      profile,
      schedule,
      binding: {
        sequence: 0,
        scenarioId,
        scheduledAt: schedule.scheduledAt,
        sampledDelayMs: schedule.sampledDelayMs,
        maxStartLatenessMs: profile.timing.maxStartLatenessMs,
      },
    };
  }
}
