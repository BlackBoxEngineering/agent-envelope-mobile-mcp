import { createHash } from 'node:crypto';

const MATRIX_TYPE = 'agentenvelope.mobileCoverageMatrix';
const OUTCOME_STATUSES = new Set(['passed', 'failed', 'indeterminate', 'skipped']);
const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;

function conditionKey(selection) {
  return JSON.stringify(Object.fromEntries(
    Object.entries(selection).filter(([dimension]) => dimension !== 'build').sort(([left], [right]) => left.localeCompare(right)),
  ));
}

function normalizeOutcomes(outcomes, scenarioIds) {
  if (!Array.isArray(outcomes)) throw new Error('differential outcomes must be an array');
  const result = new Map();
  for (const outcome of outcomes) {
    if (!scenarioIds.has(outcome?.scenarioId) || result.has(outcome.scenarioId) || !OUTCOME_STATUSES.has(outcome.status)) {
      throw new Error('differential outcomes contain an unknown, duplicate or invalid result');
    }
    if (!Array.isArray(outcome.actionRefs ?? []) || (outcome.actionRefs ?? []).length > 32) {
      throw new Error('differential outcome action references are invalid');
    }
    const evidenceIds = [];
    for (const reference of outcome.actionRefs ?? []) {
      if (reference?.evidenceId !== null && reference?.evidenceId !== undefined) {
        if (!SAFE_ID.test(reference.evidenceId) || evidenceIds.length >= 32) {
          throw new Error('differential outcome evidence reference is invalid');
        }
        evidenceIds.push(reference.evidenceId);
      }
    }
    result.set(outcome.scenarioId, { status: outcome.status, evidenceIds: [...new Set(evidenceIds)] });
  }
  return result;
}

function classification(baseline, candidate) {
  if (!baseline || !candidate) return 'pending';
  if (['indeterminate', 'skipped'].includes(baseline.status) || ['indeterminate', 'skipped'].includes(candidate.status)) {
    return 'inconclusive';
  }
  if (baseline.status === 'passed' && candidate.status === 'failed') return 'regression';
  if (baseline.status === 'failed' && candidate.status === 'passed') return 'improvement';
  return baseline.status === 'passed' ? 'stable_pass' : 'stable_failure';
}

function findingId({ matrixId, baselineScenarioId, candidateScenarioId }) {
  const digest = createHash('sha256').update(JSON.stringify({ matrixId, baselineScenarioId, candidateScenarioId })).digest('hex');
  return `ae-diff-${digest.slice(0, 24)}`;
}

export function compareCoverageBuilds({ matrix, outcomes, baselineBuildId, candidateBuildId }) {
  if (matrix?.type !== MATRIX_TYPE || matrix.version !== 1 || !SAFE_ID.test(matrix.matrixId ?? '')
    || !Array.isArray(matrix.dimensions) || !matrix.dimensions.includes('build') || !Array.isArray(matrix.scenarios)) {
    throw new Error('differential coverage matrix has an unsupported format');
  }
  if (!SAFE_ID.test(baselineBuildId ?? '') || !SAFE_ID.test(candidateBuildId ?? '') || baselineBuildId === candidateBuildId) {
    throw new Error('differential build ids must be distinct valid ids');
  }
  const scenarioIds = new Set();
  const pairs = new Map();
  for (const scenario of matrix.scenarios) {
    if (!SAFE_ID.test(scenario?.scenarioId ?? '') || scenarioIds.has(scenario.scenarioId) || !scenario.selection) {
      throw new Error('differential matrix contains an invalid or duplicate scenario');
    }
    const selectionEntries = Object.entries(scenario.selection);
    if (!selectionEntries.length || selectionEntries.some(([dimension, value]) => !SAFE_ID.test(dimension) || !SAFE_ID.test(value))) {
      throw new Error('differential matrix contains an invalid scenario selection');
    }
    scenarioIds.add(scenario.scenarioId);
    if (![baselineBuildId, candidateBuildId].includes(scenario.selection.build)) continue;
    const key = conditionKey(scenario.selection);
    const pair = pairs.get(key) ?? { selection: JSON.parse(key), baseline: null, candidate: null };
    const side = scenario.selection.build === baselineBuildId ? 'baseline' : 'candidate';
    if (pair[side]) throw new Error(`differential matrix contains duplicate ${side} conditions`);
    pair[side] = scenario;
    pairs.set(key, pair);
  }
  if (!pairs.size) throw new Error('differential matrix contains no selected build scenarios');
  const normalized = normalizeOutcomes(outcomes, scenarioIds);
  const comparisons = [...pairs.values()].map((pair) => {
    const baselineOutcome = pair.baseline ? normalized.get(pair.baseline.scenarioId) ?? null : null;
    const candidateOutcome = pair.candidate ? normalized.get(pair.candidate.scenarioId) ?? null : null;
    const result = classification(baselineOutcome, candidateOutcome);
    return {
      selection: pair.selection,
      classification: result,
      baseline: pair.baseline ? {
        scenarioId: pair.baseline.scenarioId,
        status: baselineOutcome?.status ?? 'pending',
        evidenceIds: baselineOutcome?.evidenceIds ?? [],
      } : null,
      candidate: pair.candidate ? {
        scenarioId: pair.candidate.scenarioId,
        status: candidateOutcome?.status ?? 'pending',
        evidenceIds: candidateOutcome?.evidenceIds ?? [],
      } : null,
      findingId: result === 'regression' ? findingId({
        matrixId: matrix.matrixId,
        baselineScenarioId: pair.baseline.scenarioId,
        candidateScenarioId: pair.candidate.scenarioId,
      }) : null,
    };
  }).sort((left, right) => JSON.stringify(left.selection).localeCompare(JSON.stringify(right.selection)));
  const counts = { pending: 0, inconclusive: 0, regression: 0, improvement: 0, stable_pass: 0, stable_failure: 0 };
  for (const comparison of comparisons) counts[comparison.classification] += 1;
  return {
    type: 'agentenvelope.mobileDifferentialReport',
    version: 1,
    matrixId: matrix.matrixId,
    baselineBuildId,
    candidateBuildId,
    comparisonCount: comparisons.length,
    counts,
    comparisons,
  };
}
