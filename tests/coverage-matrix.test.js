import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  assignCoverageMatrix,
  createCoverageMatrix,
  selectCoveragePlan,
  summarizeCoverage,
  validateCoveragePlan,
} from '../src/coverage/matrix.js';

const planPath = join(process.cwd(), 'config', 'coverage', 'android-browser-v1.json');

async function loadPlan() {
  return JSON.parse(await readFile(planPath, 'utf8'));
}

test('coverage matrix is deterministic, bounded and ordered by explicit risk', async () => {
  const plan = await loadPlan();
  const first = createCoverageMatrix({ plan, seed: 'coverage-test-seed' });
  const second = createCoverageMatrix({ plan, seed: 'coverage-test-seed' });

  assert.deepEqual(first, second);
  assert.equal(first.scenarioCount, 80);
  assert.equal(first.executableCount, 5);
  assert.equal(first.plannedCount, 75);
  assert.deepEqual(first.dimensionValues.persona, [
    'routine-commuter-v1',
    'field-worker-v1',
    'social-user-v1',
    'low-engagement-user-v1',
    'accessibility-slow-input-v1',
  ]);
  assert.ok(first.scenarios[0].riskScore >= first.scenarios.at(-1).riskScore);
  assert.equal(first.scenarios[0].priority, 1);
  assert.match(first.seedHash, /^sha256:[a-f0-9]{64}$/);
  await assert.rejects(
    async () => createCoverageMatrix({ plan, seed: 'coverage-test-seed', maxScenarios: 79 }),
    /above the 79 limit/,
  );
});

test('coverage assignments withhold unsupported scenarios and distribute executable work once', async () => {
  const matrix = createCoverageMatrix({ plan: await loadPlan(), seed: 'assignment-seed' });
  const result = assignCoverageMatrix({ matrix, deviceIds: ['device-01', 'device-02', 'device-03'] });
  const assigned = result.assignments.flatMap((assignment) => assignment.scenarios);

  assert.equal(assigned.length, matrix.executableCount);
  assert.equal(new Set(assigned.map((scenario) => scenario.scenarioId)).size, matrix.executableCount);
  assert.ok(assigned.every((scenario) => scenario.supportStatus === 'executable'));
  assert.equal(result.withheldPlannedCount, matrix.plannedCount);
  assert.deepEqual(result.assignments.map((assignment) => assignment.scenarios.length), [2, 2, 1]);
});

test('coverage report summarizes outcomes by status and dimension value', async () => {
  const matrix = createCoverageMatrix({ plan: await loadPlan(), seed: 'report-seed' });
  const outcomes = [
    { scenarioId: matrix.scenarios[0].scenarioId, status: 'failed' },
    { scenarioId: matrix.scenarios[1].scenarioId, status: 'passed' },
    { scenarioId: matrix.scenarios[2].scenarioId, status: 'indeterminate' },
  ];
  const report = summarizeCoverage({ matrix, outcomes });

  assert.deepEqual(report.statusCounts, { pending: 77, passed: 1, failed: 1, indeterminate: 1, skipped: 0 });
  assert.equal(report.completionRatio, 3 / 80);
  const failed = matrix.scenarios[0];
  for (const [dimension, valueId] of Object.entries(failed.selection)) {
    assert.ok(report.dimensionCoverage[dimension][valueId].failed >= 1);
  }
});

test('coverage assignments respect device selectors and bounded campaign capacity', async () => {
  const matrix = createCoverageMatrix({ plan: await loadPlan(), seed: 'capability-assignment-seed' });
  const result = assignCoverageMatrix({
    matrix,
    devices: [
      { deviceId: 'device-01', selectors: { persona: ['routine-commuter-v1'] } },
      { deviceId: 'device-02', selectors: { persona: ['field-worker-v1'] } },
    ],
    maxScenariosPerDevice: 1,
  });

  assert.equal(result.assignedScenarioCount, 2);
  assert.equal(result.withheldIncompatibleCount, 3);
  assert.equal(result.withheldCapacityCount, 0);
  assert.equal(result.assignments[0].scenarios[0].selection.persona, 'routine-commuter-v1');
  assert.equal(result.assignments[1].scenarios[0].selection.persona, 'field-worker-v1');
});

test('operator persona selection is bounded, retained and prunes irrelevant risk rules', async () => {
  const source = await loadPlan();
  const selected = selectCoveragePlan({
    plan: source,
    selections: { persona: ['social-user-v1', 'low-engagement-user-v1'] },
  });
  const matrix = createCoverageMatrix({ plan: selected, seed: 'operator-persona-selection' });

  assert.deepEqual(matrix.dimensionValues.persona, ['social-user-v1', 'low-engagement-user-v1']);
  assert.equal(matrix.scenarioCount, 32);
  assert.equal(matrix.executableCount, 2);
  assert.equal(matrix.plannedCount, 30);
  assert.deepEqual(selected.riskRules.map(({ ruleId }) => ruleId), [
    'social-interruptions',
    'low-engagement-degraded-network',
    'vpn-route-change',
  ]);
  assert.equal(source.dimensions.persona.length, 5);

  assert.throws(() => selectCoveragePlan({
    plan: source,
    selections: { persona: ['unknown-persona'] },
  }), /unknown value/);
  assert.throws(() => selectCoveragePlan({
    plan: source,
    selections: { persona: ['social-user-v1', 'social-user-v1'] },
  }), /invalid or duplicate/);
});

test('coverage plan rejects unknown risk-rule values', async () => {
  const plan = await loadPlan();
  plan.riskRules[0].when.network = 'unknown-network';
  assert.throws(() => validateCoveragePlan(plan), /unknown value/);
});
