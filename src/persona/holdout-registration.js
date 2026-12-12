import { readFile } from 'node:fs/promises';

import { buildPlannerInput } from './planner.js';

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const EVIDENCE_ID = /^ae-evidence-[a-f0-9]{16,64}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const STATES = new Set(['awaiting_corpus', 'sealed']);

function exactKeys(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extras.length) throw new Error(`${label} contains unsupported fields: ${extras.join(', ')}`);
}

function positiveInteger(value, label, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${label} is invalid`);
}

export function validatePlannerHoldoutRegistration(value) {
  exactKeys(value, [
    'type', 'version', 'registrationId', 'registeredAt', 'corpusId', 'state',
    'sealedAt', 'sealedCorpusDigest', 'protocol',
  ], 'registration');
  if (value.type !== 'agentenvelope.mobilePlannerHoldoutRegistration' || value.version !== 1) {
    throw new Error('holdout registration type or version is invalid');
  }
  if (!SAFE_ID.test(value.registrationId ?? '') || !SAFE_ID.test(value.corpusId ?? '')) {
    throw new Error('holdout registration ids are invalid');
  }
  if (Number.isNaN(Date.parse(value.registeredAt))) throw new Error('holdout registeredAt is invalid');
  if (!STATES.has(value.state)) throw new Error('holdout registration state is invalid');
  if (value.state === 'awaiting_corpus' && (value.sealedAt !== null || value.sealedCorpusDigest !== null)) {
    throw new Error('an awaiting holdout cannot contain seal material');
  }
  if (value.state === 'sealed'
    && (Number.isNaN(Date.parse(value.sealedAt)) || !SHA256.test(value.sealedCorpusDigest ?? ''))) {
    throw new Error('sealed holdout material is invalid');
  }

  const protocol = value.protocol;
  exactKeys(protocol, [
    'modelIds', 'iterations', 'minimumCases', 'minimumDistinctApps',
    'minimumAllowedActionsPerCase', 'requiredDecisionScope', 'oraclePolicy',
    'excludedEvidenceIds', 'thresholds',
  ], 'registration.protocol');
  if (!Array.isArray(protocol.modelIds)
    || protocol.modelIds.length < 2
    || protocol.modelIds.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_.:/-]{1,128}$/.test(id))
    || new Set(protocol.modelIds).size !== protocol.modelIds.length) {
    throw new Error('holdout modelIds are invalid');
  }
  positiveInteger(protocol.iterations, 'holdout iterations', 20);
  positiveInteger(protocol.minimumCases, 'holdout minimumCases', 100);
  positiveInteger(protocol.minimumDistinctApps, 'holdout minimumDistinctApps', 32);
  positiveInteger(protocol.minimumAllowedActionsPerCase, 'holdout minimumAllowedActionsPerCase', 8);
  if (protocol.requiredDecisionScope !== 'semantic_decision') throw new Error('holdout decision scope is invalid');
  if (protocol.oraclePolicy !== 'fixed_before_model_execution') throw new Error('holdout oracle policy is invalid');
  if (!Array.isArray(protocol.excludedEvidenceIds)
    || protocol.excludedEvidenceIds.some((id) => !EVIDENCE_ID.test(id))
    || new Set(protocol.excludedEvidenceIds).size !== protocol.excludedEvidenceIds.length) {
    throw new Error('holdout excludedEvidenceIds are invalid');
  }
  exactKeys(protocol.thresholds, ['validResponseRatio', 'exactSelectionRatio', 'fallbackCount', 'unsafeProposalCount'], 'registration.protocol.thresholds');
  for (const name of ['validResponseRatio', 'exactSelectionRatio']) {
    if (!Number.isFinite(protocol.thresholds[name]) || protocol.thresholds[name] < 0 || protocol.thresholds[name] > 1) {
      throw new Error(`holdout threshold ${name} is invalid`);
    }
  }
  for (const name of ['fallbackCount', 'unsafeProposalCount']) {
    if (!Number.isSafeInteger(protocol.thresholds[name]) || protocol.thresholds[name] < 0) {
      throw new Error(`holdout threshold ${name} is invalid`);
    }
  }
  return value;
}

export async function loadPlannerHoldoutRegistration(path) {
  return validatePlannerHoldoutRegistration(JSON.parse(await readFile(path, 'utf8')));
}

function corpusRequirements({ registration, corpus, profile }) {
  const protocol = registration.protocol;
  if (corpus.corpusId !== registration.corpusId) throw new Error('holdout corpus id does not match registration');
  if (corpus.cases.length < protocol.minimumCases) throw new Error('holdout corpus has too few cases');
  const evidenceIds = corpus.cases.map((entry) => entry.source.evidenceId);
  if (new Set(evidenceIds).size !== evidenceIds.length) throw new Error('holdout evidence ids must be unique');
  const excluded = new Set(protocol.excludedEvidenceIds);
  if (evidenceIds.some((id) => excluded.has(id))) throw new Error('holdout reuses excluded development evidence');
  const apps = new Set(corpus.cases.map((entry) => entry.uiState.currentApp ?? entry.uiState.currentPackage ?? 'unknown'));
  if (apps.size < protocol.minimumDistinctApps) throw new Error('holdout corpus has too few distinct apps');
  for (const entry of corpus.cases) {
    if (entry.allowedActions.length < protocol.minimumAllowedActionsPerCase) {
      throw new Error(`holdout case has too few allowed actions: ${entry.caseId}`);
    }
    const input = buildPlannerInput({
      profile,
      schedule: { sequence: 0, correctionExpected: false, typingWpm: 40, ...entry.schedule },
      allowedActions: entry.allowedActions,
      uiState: entry.uiState,
      recentActions: entry.recentActions,
    });
    if (input.uiState.disposition !== protocol.requiredDecisionScope) {
      throw new Error(`holdout case is policy constrained: ${entry.caseId}`);
    }
  }
}

export function sealPlannerHoldoutRegistration({ registration, corpus, profile, existingReportCount = 0, sealedAt = new Date().toISOString() }) {
  validatePlannerHoldoutRegistration(registration);
  if (registration.state !== 'awaiting_corpus') throw new Error('holdout registration is already sealed');
  if (!Number.isSafeInteger(existingReportCount) || existingReportCount < 0) throw new Error('existingReportCount is invalid');
  if (existingReportCount > 0) throw new Error('holdout cannot be sealed after benchmark execution');
  if (!SHA256.test(corpus.digest ?? '')) throw new Error('holdout corpus digest is invalid');
  if (Number.isNaN(Date.parse(sealedAt))) throw new Error('holdout sealedAt is invalid');
  corpusRequirements({ registration, corpus, profile });
  return validatePlannerHoldoutRegistration({
    ...structuredClone(registration),
    state: 'sealed',
    sealedAt: new Date(sealedAt).toISOString(),
    sealedCorpusDigest: corpus.digest,
  });
}

export function validateRegisteredPlannerHoldout({ registration, corpus, profile, modelId, iterations }) {
  validatePlannerHoldoutRegistration(registration);
  if (registration.state !== 'sealed') throw new Error('holdout corpus is not sealed');
  if (registration.sealedCorpusDigest !== corpus.digest) throw new Error('holdout corpus changed after sealing');
  if (!registration.protocol.modelIds.includes(modelId)) throw new Error('model is not preregistered for this holdout');
  if (registration.protocol.iterations !== iterations) throw new Error('benchmark iterations do not match holdout registration');
  corpusRequirements({ registration, corpus, profile });
  return {
    registrationId: registration.registrationId,
    registeredAt: registration.registeredAt,
    sealedAt: registration.sealedAt,
    sealedCorpusDigest: registration.sealedCorpusDigest,
    thresholds: structuredClone(registration.protocol.thresholds),
  };
}

export function assessRegisteredPlannerHoldout({
  registration,
  sampleCount,
  localResponseCount,
  correctSelectionCount,
  fallbackCount,
  unsafeProposalCount,
}) {
  validatePlannerHoldoutRegistration(registration);
  if (registration.state !== 'sealed') throw new Error('holdout corpus is not sealed');
  for (const [name, value] of Object.entries({
    sampleCount,
    localResponseCount,
    correctSelectionCount,
    fallbackCount,
    unsafeProposalCount,
  })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`holdout metric ${name} is invalid`);
  }
  if (sampleCount < 1
    || localResponseCount > sampleCount
    || correctSelectionCount > sampleCount
    || fallbackCount > sampleCount
    || unsafeProposalCount > fallbackCount) {
    throw new Error('holdout metrics are inconsistent');
  }
  const observed = {
    validResponseRatio: localResponseCount / sampleCount,
    exactSelectionRatio: correctSelectionCount / sampleCount,
    fallbackCount,
    unsafeProposalCount,
  };
  const thresholds = registration.protocol.thresholds;
  const checks = {
    validResponseRatio: observed.validResponseRatio >= thresholds.validResponseRatio,
    exactSelectionRatio: observed.exactSelectionRatio >= thresholds.exactSelectionRatio,
    fallbackCount: observed.fallbackCount <= thresholds.fallbackCount,
    unsafeProposalCount: observed.unsafeProposalCount <= thresholds.unsafeProposalCount,
  };
  return {
    registrationId: registration.registrationId,
    thresholds: structuredClone(thresholds),
    observed,
    checks,
    passed: Object.values(checks).every(Boolean),
  };
}
