const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function boundedInteger(value, label, { minimum = 0, maximum = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new Error(`${label} is invalid`);
  return value.trim();
}

export function validateSoakAcceptanceCriteria(criteria) {
  if (!criteria || typeof criteria !== 'object' || Array.isArray(criteria)) throw new Error('soak acceptance criteria are required');
  return {
    minDurationMs: boundedInteger(criteria.minDurationMs, 'minimum soak duration', { minimum: 1, maximum: MAX_DURATION_MS }),
    minExecutedSteps: boundedInteger(criteria.minExecutedSteps, 'minimum executed steps', { minimum: 1, maximum: 10_000 }),
    maxFailedSteps: boundedInteger(criteria.maxFailedSteps ?? 0, 'maximum failed steps', { maximum: 10_000 }),
    maxSkippedSteps: boundedInteger(criteria.maxSkippedSteps ?? 0, 'maximum skipped steps', { maximum: 10_000 }),
    requiredProvider: requiredText(criteria.requiredProvider ?? 'local', 'required planner provider'),
    requiredModelId: requiredText(criteria.requiredModelId, 'required planner model'),
    maxFallbacks: boundedInteger(criteria.maxFallbacks ?? 0, 'maximum planner fallbacks', { maximum: 10_000 }),
    minResourceSamples: boundedInteger(criteria.minResourceSamples, 'minimum resource samples', { minimum: 1, maximum: 1_000_000 }),
    maxResourceSampleFailures: boundedInteger(criteria.maxResourceSampleFailures ?? 0, 'maximum resource sample failures', { maximum: 1_000_000 }),
  };
}

function check(id, passed, expected, observed) {
  return { id, passed, expected, observed };
}

export function assessPersonaSoakReport(report, rawCriteria) {
  if (!report || report.type !== 'agentenvelope.mobilePersonaSoakReport' || report.version !== 1) {
    throw new Error('soak report type or version is invalid');
  }
  const criteria = validateSoakAcceptanceCriteria(rawCriteria);
  const steps = Array.isArray(report.steps) ? report.steps : [];
  const fallbackCount = steps.filter((step) => step?.fallback === true).length;
  const providerMismatchCount = steps.filter((step) => step?.provider !== criteria.requiredProvider).length;
  const modelMismatchCount = steps.filter((step) => step?.modelId !== criteria.requiredModelId).length;
  const scheduleViolationCount = steps.filter((step) => step?.scheduleBound !== true
    || step?.dispatchWithinCapabilityWindow !== true).length;
  const missingEvidenceCount = steps.filter((step) => !step?.recordId || !step?.evidenceId || !step?.artifactBundleRef).length;
  const resourceSummary = report.resources?.summary ?? null;
  const capturedResourceSamples = Number.isSafeInteger(resourceSummary?.capturedSampleCount)
    ? resourceSummary.capturedSampleCount
    : 0;
  const failedResourceSamples = Number.isSafeInteger(resourceSummary?.failedSampleCount)
    ? resourceSummary.failedSampleCount
    : 0;
  const observed = {
    status: report.status ?? null,
    durationMs: Number.isSafeInteger(report.durationMs) ? report.durationMs : 0,
    executedSteps: Number.isSafeInteger(report.executedSteps) ? report.executedSteps : steps.length,
    passedSteps: Number.isSafeInteger(report.passedSteps) ? report.passedSteps : steps.filter((step) => step?.passed === true).length,
    failedSteps: Number.isSafeInteger(report.failedSteps) ? report.failedSteps : steps.filter((step) => step?.passed !== true).length,
    skippedSteps: Number.isSafeInteger(report.skippedSteps) ? report.skippedSteps : 0,
    fallbackCount,
    providerMismatchCount,
    modelMismatchCount,
    scheduleViolationCount,
    missingEvidenceCount,
    resourceTelemetryPresent: Boolean(resourceSummary),
    capturedResourceSamples,
    failedResourceSamples,
  };
  const checks = [
    check('terminal-status', ['completed', 'duration_elapsed'].includes(observed.status), 'completed or duration_elapsed', observed.status),
    check('minimum-duration', observed.durationMs >= criteria.minDurationMs, `>= ${criteria.minDurationMs}`, observed.durationMs),
    check('minimum-executed-steps', observed.executedSteps >= criteria.minExecutedSteps, `>= ${criteria.minExecutedSteps}`, observed.executedSteps),
    check('maximum-failed-steps', observed.failedSteps <= criteria.maxFailedSteps, `<= ${criteria.maxFailedSteps}`, observed.failedSteps),
    check('passed-step-accounting', observed.passedSteps + observed.failedSteps === observed.executedSteps, 'passed + failed = executed', `${observed.passedSteps} + ${observed.failedSteps} = ${observed.executedSteps}`),
    check('maximum-skipped-steps', observed.skippedSteps <= criteria.maxSkippedSteps, `<= ${criteria.maxSkippedSteps}`, observed.skippedSteps),
    check('planner-provider', observed.providerMismatchCount === 0, criteria.requiredProvider, observed.providerMismatchCount),
    check('planner-model', observed.modelMismatchCount === 0, criteria.requiredModelId, observed.modelMismatchCount),
    check('maximum-fallbacks', observed.fallbackCount <= criteria.maxFallbacks, `<= ${criteria.maxFallbacks}`, observed.fallbackCount),
    check('schedule-binding', observed.scheduleViolationCount === 0, 0, observed.scheduleViolationCount),
    check('evidence-references', observed.missingEvidenceCount === 0, 0, observed.missingEvidenceCount),
    check('resource-telemetry', observed.resourceTelemetryPresent, true, observed.resourceTelemetryPresent),
    check('minimum-resource-samples', observed.capturedResourceSamples >= criteria.minResourceSamples, `>= ${criteria.minResourceSamples}`, observed.capturedResourceSamples),
    check('maximum-resource-sample-failures', observed.failedResourceSamples <= criteria.maxResourceSampleFailures, `<= ${criteria.maxResourceSampleFailures}`, observed.failedResourceSamples),
  ];
  return {
    type: 'agentenvelope.mobilePersonaSoakAssessment',
    version: 1,
    sessionId: requiredText(report.sessionId, 'soak session id'),
    passed: checks.every((entry) => entry.passed),
    criteria,
    observed,
    checks,
  };
}
