import assert from 'node:assert/strict';
import test from 'node:test';

import { compareCoverageBuilds } from '../src/coverage/differential.js';
import { createCoverageMatrix } from '../src/coverage/matrix.js';

function matrix() {
  return createCoverageMatrix({
    seed: 'differential-test',
    plan: {
      type: 'agentenvelope.mobileCoveragePlan',
      version: 1,
      planId: 'differential-test',
      dimensions: {
        build: [
          { id: 'baseline-build', riskWeight: 1, supported: true },
          { id: 'candidate-build', riskWeight: 2, supported: true },
        ],
        persona: [
          { id: 'routine-commuter-v1', riskWeight: 1, supported: true },
          { id: 'field-worker-v1', riskWeight: 2, supported: true },
        ],
        destination: [{ id: 'home', riskWeight: 1, supported: true }],
      },
      riskRules: [],
    },
  });
}

function scenarioId(value, build, persona) {
  return value.scenarios.find((scenario) => scenario.selection.build === build && scenario.selection.persona === persona).scenarioId;
}

test('differential oracle identifies regression and improvement with bounded evidence references', () => {
  const value = matrix();
  const report = compareCoverageBuilds({
    matrix: value,
    baselineBuildId: 'baseline-build',
    candidateBuildId: 'candidate-build',
    outcomes: [
      { scenarioId: scenarioId(value, 'baseline-build', 'routine-commuter-v1'), status: 'passed', actionRefs: [{ evidenceId: 'evidence-base-1' }] },
      { scenarioId: scenarioId(value, 'candidate-build', 'routine-commuter-v1'), status: 'failed', actionRefs: [{ evidenceId: 'evidence-candidate-1' }] },
      { scenarioId: scenarioId(value, 'baseline-build', 'field-worker-v1'), status: 'failed', actionRefs: [{ evidenceId: 'evidence-base-2' }] },
      { scenarioId: scenarioId(value, 'candidate-build', 'field-worker-v1'), status: 'passed', actionRefs: [{ evidenceId: 'evidence-candidate-2' }] },
    ],
  });

  assert.deepEqual(report.counts, {
    pending: 0,
    inconclusive: 0,
    regression: 1,
    improvement: 1,
    stable_pass: 0,
    stable_failure: 0,
  });
  const regression = report.comparisons.find((comparison) => comparison.classification === 'regression');
  assert.match(regression.findingId, /^ae-diff-[a-f0-9]{24}$/);
  assert.deepEqual(regression.baseline.evidenceIds, ['evidence-base-1']);
  assert.deepEqual(regression.candidate.evidenceIds, ['evidence-candidate-1']);
  assert.equal('build' in regression.selection, false);
});

test('differential oracle reports pending and inconclusive pairs without claiming regressions', () => {
  const value = matrix();
  const report = compareCoverageBuilds({
    matrix: value,
    baselineBuildId: 'baseline-build',
    candidateBuildId: 'candidate-build',
    outcomes: [
      { scenarioId: scenarioId(value, 'baseline-build', 'routine-commuter-v1'), status: 'passed' },
      { scenarioId: scenarioId(value, 'candidate-build', 'routine-commuter-v1'), status: 'indeterminate' },
    ],
  });
  assert.equal(report.counts.inconclusive, 1);
  assert.equal(report.counts.pending, 1);
  assert.equal(report.counts.regression, 0);
  assert.equal(report.comparisons.every((comparison) => comparison.findingId === null), true);
});

test('differential oracle rejects duplicate and unknown outcomes', () => {
  const value = matrix();
  const known = scenarioId(value, 'baseline-build', 'routine-commuter-v1');
  assert.throws(() => compareCoverageBuilds({
    matrix: value,
    baselineBuildId: 'baseline-build',
    candidateBuildId: 'candidate-build',
    outcomes: [{ scenarioId: known, status: 'passed' }, { scenarioId: known, status: 'passed' }],
  }), /unknown, duplicate or invalid/);
  assert.throws(() => compareCoverageBuilds({
    matrix: value,
    baselineBuildId: 'baseline-build',
    candidateBuildId: 'candidate-build',
    outcomes: [{ scenarioId: 'unknown-scenario', status: 'passed' }],
  }), /unknown, duplicate or invalid/);
});
