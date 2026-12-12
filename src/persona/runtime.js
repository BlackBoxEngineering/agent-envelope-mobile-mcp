import { createHash } from 'node:crypto';

import { ResilientPersonaPlanner, DeterministicPersonaPlanner } from './planner.js';
import { SeededPersonaScheduler } from './scheduler.js';

function hashSeed(seed) {
  if (typeof seed !== 'string' || !seed) throw new Error('persona seed is required');
  return `sha256:${createHash('sha256').update(seed).digest('hex')}`;
}

export class PersonaRuntime {
  constructor({ gateway, planner, scheduler = new SeededPersonaScheduler(), destinationIds, observationProfileIds = ['ui-state-v1'], stateStore = null, clock = () => Date.now() }) {
    if (!gateway || typeof gateway.openDestination !== 'function') throw new Error('mobile gateway is required');
    if (!Array.isArray(destinationIds) || !destinationIds.length) throw new Error('at least one destination id is required');
    if (!Array.isArray(observationProfileIds) || (typeof gateway.captureState === 'function' && !observationProfileIds.length)) {
      throw new Error('at least one observation profile id is required');
    }
    this.gateway = gateway;
    this.scheduler = scheduler;
    this.planner = planner instanceof ResilientPersonaPlanner
      ? planner
      : new ResilientPersonaPlanner({ primary: planner, fallback: new DeterministicPersonaPlanner() });
    this.destinationIds = [...new Set(destinationIds)];
    this.observationProfileIds = [...new Set(observationProfileIds)];
    this.captureStateEnabled = typeof gateway.captureState === 'function';
    this.stateStore = stateStore;
    this.clock = clock;
  }

  async runDueStep({ deviceId, profile, seed, sequence, previousAt, now = Date.now(), uiState, recentActions }) {
    const allowedActions = this.#allowedActions();
    const schedule = this.scheduler.planNext({
      profile,
      seed,
      campaignId: this.gateway.campaignId,
      deviceId,
      sequence,
      previousAt,
      allowedIntents: allowedActions.map((action) => action.intent),
    });
    if (new Date(schedule.scheduledAt).getTime() > new Date(now).getTime()) {
      return { status: 'scheduled', schedule, planner: null, result: null };
    }
    const planner = await this.planner.propose({ profile, schedule, allowedActions, uiState, recentActions });
    const result = await this.#dispatch({ deviceId, proposal: planner.proposal, personaSchedule: this.#scheduleBinding(schedule, profile) });
    return { status: 'executed', schedule, planner, result };
  }

  async runNextStep({ deviceId, profile, seed, startedAt, now = this.clock(), uiState, uiStateProvider = null, recentActions }) {
    if (!this.stateStore
      || typeof this.stateStore.loadPersonaState !== 'function'
      || typeof this.stateStore.claimPersonaStep !== 'function'
      || typeof this.stateStore.completePersonaStep !== 'function') {
      throw new Error('durable persona state store is required');
    }
    const seedHash = hashSeed(seed);
    const identity = {
      campaignId: this.gateway.campaignId,
      deviceId,
      personaId: profile.personaId,
      seedHash,
    };
    const state = await this.stateStore.loadPersonaState({
      ...identity,
      startedAt: startedAt ?? new Date(now).toISOString(),
    });
    if (state.phase === 'executing') {
      return { status: 'recovery_required', state, schedule: null, planner: null, result: null };
    }

    const allowedActions = this.#allowedActions();
    const schedule = this.scheduler.planNext({
      profile,
      seed,
      campaignId: this.gateway.campaignId,
      deviceId,
      sequence: state.sequence,
      previousAt: state.previousAt,
      allowedIntents: allowedActions.map((action) => action.intent),
    });
    if (new Date(schedule.scheduledAt).getTime() > new Date(now).getTime()) {
      return { status: 'scheduled', state, schedule, planner: null, result: null };
    }

    const scheduledAtMs = new Date(schedule.scheduledAt).getTime();
    if (new Date(now).getTime() > scheduledAtMs + profile.timing.maxStartLatenessMs) {
      const claim = await this.stateStore.claimPersonaStep({
        ...identity,
        sequence: state.sequence,
        schedule,
        claimedAt: new Date(now).toISOString(),
      });
      if (!claim.claimed) {
        return {
          status: claim.state.phase === 'executing' ? 'recovery_required' : 'contended',
          state: claim.state,
          schedule,
          planner: null,
          result: null,
        };
      }
      const skippedAt = new Date(now).toISOString();
      const nextState = await this.stateStore.completePersonaStep({
        ...identity,
        sequence: state.sequence,
        completedAt: skippedAt,
        outcome: {
          status: 'missed_schedule',
          scheduledAt: schedule.scheduledAt,
          skippedAt,
        },
      });
      return {
        status: 'skipped',
        reason: 'missed_schedule',
        state: nextState,
        schedule,
        planner: null,
        result: null,
      };
    }

    const claim = await this.stateStore.claimPersonaStep({
      ...identity,
      sequence: state.sequence,
      schedule,
      claimedAt: new Date(now).toISOString(),
    });
    if (!claim.claimed) {
      return {
        status: claim.state.phase === 'executing' ? 'recovery_required' : 'contended',
        state: claim.state,
        schedule,
        planner: null,
        result: null,
      };
    }

    let recoveryStage = 'ui_state';
    try {
      if (uiStateProvider !== null && typeof uiStateProvider !== 'function') throw new Error('uiStateProvider must be a function');
      const currentUiState = uiStateProvider ? await uiStateProvider() : uiState;
      const durableLastOutcome = state.lastOutcome?.status === 'failed'
        ? 'action_failed'
        : state.lastOutcome?.status === 'passed'
          ? 'passed'
          : null;
      const plannerUiState = {
        ...(currentUiState ?? {}),
        ...(!currentUiState?.lastOutcome && durableLastOutcome ? { lastOutcome: durableLastOutcome } : {}),
      };
      recoveryStage = 'planner';
      const planner = await this.planner.propose({ profile, schedule, allowedActions, uiState: plannerUiState, recentActions });
      recoveryStage = 'dispatch';
      const result = await this.#dispatch({ deviceId, proposal: planner.proposal, personaSchedule: this.#scheduleBinding(schedule, profile) });
      const completedAt = new Date(this.clock()).toISOString();
      recoveryStage = 'state_completion';
      const nextState = await this.stateStore.completePersonaStep({
        ...identity,
        sequence: state.sequence,
        completedAt,
        outcome: {
          status: result.passed ? 'passed' : 'failed',
          recordId: result.recordId ?? null,
          evidenceId: result.evidence?.evidenceId ?? null,
        },
      });
      return {
        status: 'executed',
        state: nextState,
        schedule,
        planner,
        result,
        timing: {
          claimedAt: claim.state.pending.claimedAt,
          completedAt,
          actualInterActionDelayMs: new Date(completedAt).getTime() - new Date(state.previousAt).getTime(),
        },
      };
    } catch (error) {
      if (error && typeof error === 'object') {
        error.personaRecoveryRequired = true;
        error.personaRecoveryStage = recoveryStage;
      }
      throw error;
    }
  }

  async resolvePendingStep({ deviceId, profile, seed, resolution, resolvedAt = this.clock() }) {
    if (!this.stateStore || typeof this.stateStore.resolvePersonaStep !== 'function') {
      throw new Error('durable persona state store is required');
    }
    return this.stateStore.resolvePersonaStep({
      campaignId: this.gateway.campaignId,
      deviceId,
      personaId: profile.personaId,
      seedHash: hashSeed(seed),
      resolution,
      resolvedAt: new Date(resolvedAt).toISOString(),
    });
  }

  #allowedActions() {
    return [
      {
        intent: 'open_destination',
        resourceIds: this.destinationIds,
        expectedState: 'browser_visible',
      },
      ...(this.captureStateEnabled ? [{
        intent: 'capture_state',
        resourceIds: this.observationProfileIds,
        expectedState: 'state_observed',
      }] : []),
    ];
  }

  #scheduleBinding(schedule, profile) {
    return {
      sequence: schedule.sequence,
      scheduledAt: schedule.scheduledAt,
      sampledDelayMs: schedule.sampledDelayMs,
      maxStartLatenessMs: profile.timing.maxStartLatenessMs,
    };
  }

  async #dispatch({ deviceId, proposal, personaSchedule }) {
    if (proposal.intent === 'open_destination') {
      return this.gateway.openDestination({
        deviceId,
        destinationId: proposal.resourceId,
        personaSchedule,
      });
    }
    if (proposal.intent === 'capture_state') {
      return this.gateway.captureState({
        deviceId,
        observationProfileId: proposal.resourceId,
        personaSchedule,
      });
    }
    throw new Error('persona runtime has no dispatcher for the proposed intent');
  }
}
