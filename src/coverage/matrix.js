import { createHash } from 'node:crypto';

const PLAN_TYPE = 'agentenvelope.mobileCoveragePlan';
const MATRIX_TYPE = 'agentenvelope.mobileCoverageMatrix';
const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;

function deterministicHash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function validateDimensions(dimensions) {
  const entries = Object.entries(dimensions ?? {});
  if (!entries.length) throw new Error('coverage plan requires at least one dimension');
  for (const [name, values] of entries) {
    if (!SAFE_ID.test(name)) throw new Error(`coverage dimension name is invalid: ${name}`);
    if (!Array.isArray(values) || !values.length) throw new Error(`coverage dimension has no values: ${name}`);
    const ids = new Set();
    for (const value of values) {
      if (!SAFE_ID.test(value?.id ?? '') || ids.has(value.id)) {
        throw new Error(`coverage dimension contains an invalid or duplicate id: ${name}`);
      }
      if (!Number.isFinite(value.riskWeight) || value.riskWeight < 0 || value.riskWeight > 10) {
        throw new Error(`coverage value riskWeight must be between zero and ten: ${name}:${value.id}`);
      }
      if (typeof value.supported !== 'boolean') {
        throw new Error(`coverage value supported flag is required: ${name}:${value.id}`);
      }
      ids.add(value.id);
    }
  }
  return entries;
}

function validateRules(rules, dimensionMap) {
  if (!Array.isArray(rules)) throw new Error('coverage riskRules must be an array');
  return rules.map((rule, index) => {
    if (!SAFE_ID.test(rule?.ruleId ?? '')) throw new Error(`coverage risk rule ${index} has an invalid id`);
    if (!rule.when || typeof rule.when !== 'object' || Array.isArray(rule.when) || !Object.keys(rule.when).length) {
      throw new Error(`coverage risk rule has no conditions: ${rule.ruleId}`);
    }
    if (!Number.isFinite(rule.addWeight) || rule.addWeight < 0 || rule.addWeight > 100) {
      throw new Error(`coverage risk rule addWeight is invalid: ${rule.ruleId}`);
    }
    for (const [dimension, valueId] of Object.entries(rule.when)) {
      if (!dimensionMap.get(dimension)?.has(valueId)) {
        throw new Error(`coverage risk rule references an unknown value: ${rule.ruleId}:${dimension}:${valueId}`);
      }
    }
    return structuredClone(rule);
  });
}

export function validateCoveragePlan(plan) {
  if (plan?.type !== PLAN_TYPE || plan.version !== 1) throw new Error('coverage plan has an unsupported format');
  if (!SAFE_ID.test(plan.planId ?? '')) throw new Error('coverage planId is invalid');
  const dimensions = validateDimensions(plan.dimensions);
  const dimensionMap = new Map(dimensions.map(([name, values]) => [name, new Set(values.map((value) => value.id))]));
  validateRules(plan.riskRules ?? [], dimensionMap);
  return structuredClone(plan);
}

export function selectCoveragePlan({ plan, selections = {} }) {
  const checked = validateCoveragePlan(plan);
  if (!selections || typeof selections !== 'object' || Array.isArray(selections)) {
    throw new Error('coverage selections must be an object');
  }
  const selectedDimensions = structuredClone(checked.dimensions);
  for (const [dimension, selectedIds] of Object.entries(selections)) {
    if (!Object.hasOwn(selectedDimensions, dimension)) {
      throw new Error(`coverage selection references an unknown dimension: ${dimension}`);
    }
    if (!Array.isArray(selectedIds)
      || !selectedIds.length
      || selectedIds.some((id) => !SAFE_ID.test(id))
      || new Set(selectedIds).size !== selectedIds.length) {
      throw new Error(`coverage selection contains invalid or duplicate ids: ${dimension}`);
    }
    const available = new Map(selectedDimensions[dimension].map((value) => [value.id, value]));
    const unknown = selectedIds.find((id) => !available.has(id));
    if (unknown) throw new Error(`coverage selection references an unknown value: ${dimension}:${unknown}`);
    const selected = new Set(selectedIds);
    selectedDimensions[dimension] = selectedDimensions[dimension].filter((value) => selected.has(value.id));
  }
  const retainedValues = new Map(Object.entries(selectedDimensions).map(([dimension, values]) => [
    dimension,
    new Set(values.map((value) => value.id)),
  ]));
  return {
    ...checked,
    dimensions: selectedDimensions,
    riskRules: checked.riskRules.filter((rule) => Object.entries(rule.when).every(
      ([dimension, valueId]) => retainedValues.get(dimension)?.has(valueId),
    )),
  };
}

function combinations(entries, index = 0, current = {}, output = []) {
  if (index === entries.length) {
    output.push(structuredClone(current));
    return output;
  }
  const [dimension, values] = entries[index];
  for (const value of values) {
    current[dimension] = value;
    combinations(entries, index + 1, current, output);
  }
  delete current[dimension];
  return output;
}

function scenarioFromCombination({ plan, seed, combination }) {
  const selection = Object.fromEntries(Object.entries(combination).map(([name, value]) => [name, value.id]));
  const baseRiskWeight = Object.values(combination).reduce((sum, value) => sum + value.riskWeight, 0);
  const matchedRules = (plan.riskRules ?? []).filter((rule) => (
    Object.entries(rule.when).every(([dimension, valueId]) => selection[dimension] === valueId)
  ));
  const addedRiskWeight = matchedRules.reduce((sum, rule) => sum + rule.addWeight, 0);
  const supported = Object.values(combination).every((value) => value.supported);
  const scenarioHash = deterministicHash({ planId: plan.planId, selection });
  return {
    type: 'agentenvelope.mobileCoverageScenario',
    version: 1,
    scenarioId: `ae-scenario-${scenarioHash.slice(0, 20)}`,
    selection,
    riskScore: baseRiskWeight + addedRiskWeight,
    matchedRiskRules: matchedRules.map((rule) => rule.ruleId),
    supportStatus: supported ? 'executable' : 'planned',
    orderingKey: deterministicHash({ seed, scenarioHash }),
  };
}

export function createCoverageMatrix({ plan, seed, maxScenarios = 10_000 }) {
  const checked = validateCoveragePlan(plan);
  if (typeof seed !== 'string' || !seed) throw new Error('coverage seed is required');
  if (!Number.isSafeInteger(maxScenarios) || maxScenarios < 1) throw new Error('maxScenarios must be a positive safe integer');
  const entries = Object.entries(checked.dimensions);
  const scenarioCount = entries.reduce((count, [, values]) => count * values.length, 1);
  if (!Number.isSafeInteger(scenarioCount) || scenarioCount > maxScenarios) {
    throw new Error(`coverage matrix would contain ${scenarioCount} scenarios, above the ${maxScenarios} limit`);
  }
  const scenarios = combinations(entries)
    .map((combination) => scenarioFromCombination({ plan: checked, seed, combination }))
    .sort((left, right) => right.riskScore - left.riskScore || left.orderingKey.localeCompare(right.orderingKey))
    .map(({ orderingKey: _orderingKey, ...scenario }, priority) => ({ ...scenario, priority: priority + 1 }));
  const matrixHash = deterministicHash({ planId: checked.planId, seed, scenarios });
  return {
    type: MATRIX_TYPE,
    version: 1,
    matrixId: `ae-matrix-${matrixHash.slice(0, 20)}`,
    planId: checked.planId,
    seedHash: `sha256:${deterministicHash(seed)}`,
    dimensions: Object.keys(checked.dimensions),
    dimensionValues: Object.fromEntries(Object.entries(checked.dimensions).map(([name, values]) => [
      name,
      values.map((value) => value.id),
    ])),
    scenarioCount: scenarios.length,
    executableCount: scenarios.filter((scenario) => scenario.supportStatus === 'executable').length,
    plannedCount: scenarios.filter((scenario) => scenario.supportStatus === 'planned').length,
    scenarios,
  };
}

export function assignCoverageMatrix({ matrix, deviceIds = null, devices = null, includePlanned = false, maxScenariosPerDevice = Number.POSITIVE_INFINITY }) {
  if (matrix?.type !== MATRIX_TYPE || matrix.version !== 1 || !Array.isArray(matrix.scenarios)) {
    throw new Error('coverage matrix has an unsupported format');
  }
  if (devices !== null) {
    if (deviceIds !== null) throw new Error('coverage assignment accepts deviceIds or devices, not both');
    if (!Array.isArray(devices) || !devices.length) throw new Error('at least one coverage device is required');
    deviceIds = devices.map((device) => device?.deviceId);
  }
  if (!Array.isArray(deviceIds) || !deviceIds.length || deviceIds.some((id) => !SAFE_ID.test(id))) {
    throw new Error('at least one valid coverage device id is required');
  }
  if (new Set(deviceIds).size !== deviceIds.length) throw new Error('coverage device ids must be unique');
  if (!(maxScenariosPerDevice === Number.POSITIVE_INFINITY
    || (Number.isSafeInteger(maxScenariosPerDevice) && maxScenariosPerDevice > 0))) {
    throw new Error('maxScenariosPerDevice must be a positive safe integer or Infinity');
  }
  const assignments = deviceIds.map((deviceId, index) => {
    const selectors = devices?.[index]?.selectors ?? {};
    if (!selectors || typeof selectors !== 'object' || Array.isArray(selectors)) {
      throw new Error(`coverage device selectors are invalid: ${deviceId}`);
    }
    const checkedSelectors = {};
    for (const [dimension, values] of Object.entries(selectors)) {
      if (!matrix.dimensions.includes(dimension)
        || !Array.isArray(values)
        || !values.length
        || values.some((value) => !SAFE_ID.test(value))) {
        throw new Error(`coverage device selector is invalid: ${deviceId}:${dimension}`);
      }
      checkedSelectors[dimension] = new Set(values);
    }
    return { deviceId, scenarios: [], selectors: checkedSelectors, order: index };
  });
  const assignable = includePlanned
    ? matrix.scenarios
    : matrix.scenarios.filter((scenario) => scenario.supportStatus === 'executable');
  let withheldIncompatibleCount = 0;
  let withheldCapacityCount = 0;
  if (devices === null && maxScenariosPerDevice === Number.POSITIVE_INFINITY) {
    assignable.forEach((scenario, index) => {
      assignments[index % assignments.length].scenarios.push(structuredClone(scenario));
    });
  } else {
    for (const scenario of assignable) {
      const compatible = assignments.filter((assignment) => Object.entries(assignment.selectors).every(
        ([dimension, values]) => values.has(scenario.selection?.[dimension]),
      ));
      if (!compatible.length) {
        withheldIncompatibleCount += 1;
        continue;
      }
      const available = compatible.filter((assignment) => assignment.scenarios.length < maxScenariosPerDevice);
      if (!available.length) {
        withheldCapacityCount += 1;
        continue;
      }
      available.sort((left, right) => left.scenarios.length - right.scenarios.length || left.order - right.order);
      available[0].scenarios.push(structuredClone(scenario));
    }
  }
  const publicAssignments = assignments.map(({ selectors: _selectors, order: _order, ...assignment }) => assignment);
  const assignedScenarioCount = publicAssignments.reduce((count, assignment) => count + assignment.scenarios.length, 0);
  return {
    type: 'agentenvelope.mobileCoverageAssignments',
    version: 1,
    matrixId: matrix.matrixId,
    deviceCount: publicAssignments.length,
    assignedScenarioCount,
    withheldPlannedCount: matrix.scenarios.length - assignable.length,
    withheldIncompatibleCount,
    withheldCapacityCount,
    assignments: publicAssignments,
  };
}

export function summarizeCoverage({ matrix, outcomes = [] }) {
  if (matrix?.type !== MATRIX_TYPE || matrix.version !== 1 || !Array.isArray(matrix.scenarios)) {
    throw new Error('coverage matrix has an unsupported format');
  }
  if (!Array.isArray(outcomes)) throw new Error('coverage outcomes must be an array');
  const scenarios = new Map(matrix.scenarios.map((scenario) => [scenario.scenarioId, scenario]));
  const accepted = new Map();
  for (const outcome of outcomes) {
    if (!scenarios.has(outcome?.scenarioId)) throw new Error(`coverage outcome references an unknown scenario: ${outcome?.scenarioId}`);
    if (!['passed', 'failed', 'indeterminate', 'skipped'].includes(outcome.status)) {
      throw new Error(`coverage outcome status is invalid: ${outcome?.status}`);
    }
    if (accepted.has(outcome.scenarioId)) throw new Error(`coverage outcome is duplicated: ${outcome.scenarioId}`);
    accepted.set(outcome.scenarioId, structuredClone(outcome));
  }
  const statusCounts = { pending: 0, passed: 0, failed: 0, indeterminate: 0, skipped: 0 };
  const dimensionCoverage = Object.fromEntries(matrix.dimensions.map((dimension) => [dimension, {}]));
  for (const scenario of matrix.scenarios) {
    const status = accepted.get(scenario.scenarioId)?.status ?? 'pending';
    statusCounts[status] += 1;
    for (const [dimension, valueId] of Object.entries(scenario.selection)) {
      const current = dimensionCoverage[dimension][valueId] ?? { planned: 0, completed: 0, failed: 0 };
      current.planned += 1;
      if (['passed', 'failed'].includes(status)) current.completed += 1;
      if (status === 'failed') current.failed += 1;
      dimensionCoverage[dimension][valueId] = current;
    }
  }
  return {
    type: 'agentenvelope.mobileCoverageReport',
    version: 1,
    matrixId: matrix.matrixId,
    scenarioCount: matrix.scenarioCount,
    statusCounts,
    completionRatio: matrix.scenarioCount ? (matrix.scenarioCount - statusCounts.pending) / matrix.scenarioCount : 0,
    dimensionCoverage,
  };
}
