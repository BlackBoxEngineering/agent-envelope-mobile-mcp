import assert from 'node:assert/strict';
import test from 'node:test';

import { assessPersonaSoakReport } from '../src/persona/soak-assessment.js';

const criteria = {
  minDurationMs: 7_200_000,
  minExecutedSteps: 20,
  maxFailedSteps: 0,
  maxSkippedSteps: 0,
  requiredProvider: 'local',
  requiredModelId: 'gpt-oss:20b',
  maxFallbacks: 0,
  minResourceSamples: 1_300,
  maxResourceSampleFailures: 0,
};

function report(overrides = {}) {
  const steps = Array.from({ length: 20 }, (_, index) => ({
    sequence: index,
    provider: 'local',
    modelId: 'gpt-oss:20b',
    fallback: false,
    passed: true,
    recordId: `record-${index}`,
    evidenceId: `evidence-${index}`,
    artifactBundleRef: `bundle-${index}`,
    scheduleBound: true,
    dispatchWithinCapabilityWindow: true,
  }));
  return {
    type: 'agentenvelope.mobilePersonaSoakReport',
    version: 1,
    sessionId: 'ae-soak-qualification-001',
    status: 'duration_elapsed',
    durationMs: 7_200_100,
    executedSteps: 20,
    passedSteps: 20,
    failedSteps: 0,
    skippedSteps: 0,
    steps,
    resources: {
      summary: { capturedSampleCount: 1_440, failedSampleCount: 0 },
    },
    ...overrides,
  };
}

test('soak assessment passes only when duration, governance, model and resource evidence meet the gate', () => {
  const assessment = assessPersonaSoakReport(report(), criteria);

  assert.equal(assessment.passed, true);
  assert.equal(assessment.sessionId, 'ae-soak-qualification-001');
  assert.equal(assessment.observed.fallbackCount, 0);
  assert.equal(assessment.observed.scheduleViolationCount, 0);
  assert.equal(assessment.checks.every((entry) => entry.passed), true);
});

test('soak assessment exposes bounded failed checks without copying step content', () => {
  const candidate = report({
    durationMs: 60_000,
    executedSteps: 1,
    passedSteps: 0,
    failedSteps: 1,
    skippedSteps: 1,
    steps: [{
      sequence: 0,
      provider: 'bedrock',
      modelId: 'other-model',
      fallback: true,
      passed: false,
      recordId: null,
      evidenceId: null,
      artifactBundleRef: null,
      scheduleBound: false,
      dispatchWithinCapabilityWindow: false,
      privateValue: 'must-not-escape',
    }],
    resources: { summary: { capturedSampleCount: 10, failedSampleCount: 2 } },
  });

  const assessment = assessPersonaSoakReport(candidate, criteria);

  assert.equal(assessment.passed, false);
  assert.deepEqual(
    assessment.checks.filter((entry) => !entry.passed).map((entry) => entry.id),
    [
      'minimum-duration',
      'minimum-executed-steps',
      'maximum-failed-steps',
      'maximum-skipped-steps',
      'planner-provider',
      'planner-model',
      'maximum-fallbacks',
      'schedule-binding',
      'evidence-references',
      'minimum-resource-samples',
      'maximum-resource-sample-failures',
    ],
  );
  assert.equal(JSON.stringify(assessment).includes('must-not-escape'), false);
});

test('soak assessment rejects invalid criteria and report types', () => {
  assert.throws(() => assessPersonaSoakReport({}, criteria), /report type or version/);
  assert.throws(() => assessPersonaSoakReport(report(), { ...criteria, minDurationMs: 0 }), /minimum soak duration/);
  assert.throws(() => assessPersonaSoakReport(report(), { ...criteria, requiredModelId: '' }), /required planner model/);
});
