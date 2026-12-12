import assert from 'node:assert/strict';
import test from 'node:test';

import { PersonaSoakSession } from '../src/persona/soak-session.js';

function executedStep(sequence, { passed = true, observedDelayFromScheduleMs = 0 } = {}) {
  return {
    schedule: {
      sequence,
      scheduledAt: `2026-09-25T09:0${sequence}:00.000Z`,
      sampledDelayMs: 20_000 + sequence,
    },
    planner: {
      provider: 'bedrock',
      modelId: 'test-model',
      fallback: false,
    },
    result: {
      passed,
      recordId: `record-${sequence}`,
      evidence: {
        evidenceId: `evidence-${sequence}`,
        artifactBundle: { bundleRef: `bundle-${sequence}` },
        timing: {
          observedAt: `2026-09-25T09:0${sequence}:01.000Z`,
          observedDelayFromScheduleMs,
          scheduleBound: true,
          gatewayDispatchWithinCapabilityWindow: true,
        },
      },
    },
  };
}

test('soak report retains verifier-safe outcome and timing references for every step', async () => {
  const clockValues = [1_000, 6_000];
  const reportedSteps = [];
  const runner = {
    async run({ onStep, onSkipped }) {
      await onSkipped({
        status: 'skipped',
        reason: 'missed_schedule',
        schedule: {
          sequence: 9,
          scheduledAt: '2026-09-25T08:00:00.000Z',
          sampledDelayMs: 45_000,
        },
      });
      await onStep(executedStep(0, { observedDelayFromScheduleMs: 100 }));
      await onStep(executedStep(1, { passed: false, observedDelayFromScheduleMs: 300 }));
      return { status: 'completed', executedSteps: 2, skippedSteps: 1 };
    },
  };
  const resourceEvents = [];
  const resources = {
    type: 'agentenvelope.mobileResourceTelemetry',
    version: 1,
    summary: { capturedSampleCount: 2 },
    samples: [],
  };
  const resourceMonitor = {
    async start() { resourceEvents.push('start'); },
    async stop() {
      resourceEvents.push('stop');
      return resources;
    },
  };
  const session = new PersonaSoakSession({ runner, clock: () => clockValues.shift(), resourceMonitor });
  const report = await session.run({
    deviceId: 'device-01',
    profile: { personaId: 'routine-commuter-v1' },
    seed: 'private-seed',
    startedAt: '2026-09-25T08:55:00.000Z',
    maxSteps: 2,
    durationMs: 60_000,
    onStep: async (step) => reportedSteps.push(step.sequence),
  });

  assert.equal(report.type, 'agentenvelope.mobilePersonaSoakReport');
  assert.equal(report.status, 'completed');
  assert.equal(report.executedSteps, 2);
  assert.equal(report.skippedSteps, 1);
  assert.equal(report.passedSteps, 1);
  assert.equal(report.failedSteps, 1);
  assert.equal(report.durationMs, 5_000);
  assert.deepEqual(report.timing, {
    sampleCount: 2,
    averageObservedDelayMs: 200,
    maximumObservedDelayMs: 300,
  });
  assert.deepEqual(reportedSteps, [0, 1]);
  assert.deepEqual(resourceEvents, ['start', 'stop']);
  assert.equal(report.resources, resources);
  assert.deepEqual(report.skipped, [{
    sequence: 9,
    scheduledAt: '2026-09-25T08:00:00.000Z',
    sampledDelayMs: 45_000,
    reason: 'missed_schedule',
  }]);
  assert.equal(report.steps[0].recordId, 'record-0');
  assert.equal(report.steps[0].artifactBundleRef, 'bundle-0');
  assert.equal(report.steps[0].scheduleBound, true);
  assert.equal(JSON.stringify(report).includes('private-seed'), false);
});

test('soak session stops at the duration bound and reports the reason', async () => {
  const runner = {
    run({ signal }) {
      return new Promise((resolve) => {
        const finish = () => resolve({ status: 'stopped', executedSteps: 0 });
        if (signal.aborted) finish();
        else signal.addEventListener('abort', finish, { once: true });
      });
    },
  };
  const report = await new PersonaSoakSession({ runner }).run({
    deviceId: 'device-01',
    profile: { personaId: 'routine-commuter-v1' },
    seed: 'duration-seed',
    maxSteps: 1,
    durationMs: 5,
  });

  assert.equal(report.status, 'duration_elapsed');
  assert.equal(report.executedSteps, 0);
  assert.deepEqual(report.steps, []);
});

test('soak session surfaces a durable-state recovery requirement', async () => {
  const runner = {
    async run() {
      return { status: 'recovery_required', executedSteps: 0 };
    },
  };
  const report = await new PersonaSoakSession({ runner }).run({
    deviceId: 'device-01',
    profile: { personaId: 'routine-commuter-v1' },
    seed: 'recovery-seed',
    maxSteps: 3,
    durationMs: 60_000,
  });

  assert.equal(report.status, 'recovery_required');
  assert.equal(report.executedSteps, 0);
});

test('soak session converts a runner exception into a terminal bounded recovery report', async () => {
  const progress = [];
  const resources = {
    type: 'agentenvelope.mobileResourceTelemetry',
    version: 1,
    summary: { capturedSampleCount: 1 },
    samples: [],
  };
  let monitorStopped = false;
  const runner = {
    async run({ onStep }) {
      await onStep(executedStep(0));
      const error = new Error('private adb failure detail');
      error.personaRecoveryRequired = true;
      error.personaRecoveryStage = 'ui_state';
      throw error;
    },
  };
  const session = new PersonaSoakSession({
    runner,
    resourceMonitor: {
      async start() {},
      async stop() {
        monitorStopped = true;
        return resources;
      },
    },
  });

  const report = await session.run({
    deviceId: 'device-01',
    profile: { personaId: 'routine-commuter-v1' },
    seed: 'private-recovery-seed',
    maxSteps: 20,
    durationMs: 60_000,
    onProgress: async (entry) => progress.push(entry),
  });

  assert.equal(report.status, 'recovery_required');
  assert.equal(report.failureReason, 'persona_recovery_required');
  assert.equal(report.recoveryStage, 'ui_state');
  assert.equal(report.executedSteps, 1);
  assert.equal(report.passedSteps, 1);
  assert.equal(report.resources, resources);
  assert.equal(monitorStopped, true);
  assert.equal(progress.at(-1).status, 'recovery_required');
  assert.equal(JSON.stringify(report).includes('private adb failure detail'), false);
  assert.equal(JSON.stringify(report).includes('private-recovery-seed'), false);
});

test('soak session omits an unrecognized recovery stage', async () => {
  const runner = {
    async run() {
      const error = new Error('private failure detail');
      error.personaRecoveryRequired = true;
      error.personaRecoveryStage = 'private_internal_stage';
      throw error;
    },
  };
  const report = await new PersonaSoakSession({ runner }).run({
    deviceId: 'device-01',
    profile: { personaId: 'routine-commuter-v1' },
    seed: 'private-stage-seed',
    maxSteps: 1,
    durationMs: 60_000,
  });

  assert.equal(report.status, 'recovery_required');
  assert.equal('recoveryStage' in report, false);
  assert.equal(JSON.stringify(report).includes('private_internal_stage'), false);
});

test('soak session honours an already-aborted caller signal', async () => {
  const caller = new AbortController();
  caller.abort();
  const runner = {
    async run({ signal }) {
      assert.equal(signal.aborted, true);
      return { status: 'stopped', executedSteps: 0 };
    },
  };
  const report = await new PersonaSoakSession({ runner }).run({
    deviceId: 'device-01',
    profile: { personaId: 'routine-commuter-v1' },
    seed: 'cancelled-seed',
    maxSteps: 1,
    durationMs: 60_000,
    signal: caller.signal,
  });

  assert.equal(report.status, 'stopped');
  assert.equal(report.executedSteps, 0);
});

test('soak session emits bounded durable progress without the persona seed', async () => {
  let now = Date.parse('2026-09-27T10:00:00.000Z');
  const progress = [];
  const runner = {
    async run({ onStep, onSkipped }) {
      await onSkipped({
        reason: 'missed_schedule',
        schedule: { sequence: 0, scheduledAt: '2026-09-27T09:59:00.000Z', sampledDelayMs: 30_000 },
      });
      await onStep(executedStep(1));
      return { status: 'completed', executedSteps: 1, skippedSteps: 1 };
    },
  };
  const session = new PersonaSoakSession({
    runner,
    clock: () => {
      now += 1_000;
      return now;
    },
  });

  const result = await session.run({
    deviceId: 'device-01',
    profile: { personaId: 'routine-commuter-v1' },
    seed: 'progress-secret-seed',
    maxSteps: 1,
    durationMs: 60_000,
    onProgress: async (entry) => progress.push(entry),
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(progress.map((entry) => entry.status), ['active', 'active', 'active', 'completed']);
  assert.equal(progress.at(-1).executedSteps, 1);
  assert.equal(progress.at(-1).skippedSteps, 1);
  assert.equal(progress.at(-1).lastSequence, 1);
  assert.equal(JSON.stringify(progress).includes('progress-secret-seed'), false);
});
