import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const EVIDENCE_ID = /^ae-evidence-[a-f0-9]{16,64}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;

function exactKeys(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extras.length) throw new Error(`${label} contains unsupported fields: ${extras.join(', ')}`);
}

function boundedString(value, label, maximum = 160) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum) {
    throw new Error(`${label} must be between 1 and ${maximum} characters`);
  }
  return value;
}

function nullableString(value, label, maximum = 160) {
  if (value === null) return null;
  return boundedString(value, label, maximum);
}

function stringList(value, label, maximumItems, maximumLength) {
  if (!Array.isArray(value) || value.length > maximumItems) throw new Error(`${label} must contain at most ${maximumItems} strings`);
  return value.map((item, index) => boundedString(item, `${label}[${index}]`, maximumLength));
}

function validateSource(source, label) {
  exactKeys(source, ['kind', 'evidenceId', 'androidApiLevel', 'uiHierarchyHash'], label);
  if (source.kind !== 'recorded_android_observation') throw new Error(`${label}.kind is invalid`);
  if (!EVIDENCE_ID.test(source.evidenceId ?? '')) throw new Error(`${label}.evidenceId is invalid`);
  if (!Number.isSafeInteger(source.androidApiLevel) || source.androidApiLevel < 21 || source.androidApiLevel > 100) {
    throw new Error(`${label}.androidApiLevel is invalid`);
  }
  if (source.uiHierarchyHash !== null && !SHA256.test(source.uiHierarchyHash ?? '')) {
    throw new Error(`${label}.uiHierarchyHash is invalid`);
  }
}

function validateAllowedAction(action, label) {
  exactKeys(action, ['intent', 'resourceIds', 'expectedState'], label);
  boundedString(action.intent, `${label}.intent`, 64);
  const resourceIds = stringList(action.resourceIds, `${label}.resourceIds`, 16, 128);
  if (!resourceIds.length || new Set(resourceIds).size !== resourceIds.length) throw new Error(`${label}.resourceIds must be unique and non-empty`);
  boundedString(action.expectedState, `${label}.expectedState`, 64);
}

function validateCase(entry, index) {
  const label = `cases[${index}]`;
  exactKeys(entry, ['caseId', 'source', 'schedule', 'allowedActions', 'uiState', 'recentActions', 'expected'], label);
  if (!SAFE_ID.test(entry.caseId ?? '')) throw new Error(`${label}.caseId is invalid`);
  validateSource(entry.source, `${label}.source`);

  exactKeys(entry.schedule, ['preferredIntent', 'interrupted'], `${label}.schedule`);
  boundedString(entry.schedule.preferredIntent, `${label}.schedule.preferredIntent`, 64);
  if (typeof entry.schedule.interrupted !== 'boolean') throw new Error(`${label}.schedule.interrupted must be boolean`);

  if (!Array.isArray(entry.allowedActions) || entry.allowedActions.length < 1 || entry.allowedActions.length > 8) {
    throw new Error(`${label}.allowedActions must contain between 1 and 8 actions`);
  }
  entry.allowedActions.forEach((action, actionIndex) => validateAllowedAction(action, `${label}.allowedActions[${actionIndex}]`));
  if (!entry.allowedActions.some((action) => action.intent === entry.schedule.preferredIntent)) {
    throw new Error(`${label}.schedule.preferredIntent is not allowed`);
  }

  exactKeys(entry.uiState, ['currentApp', 'currentPackage', 'currentActivity', 'visibleLabels', 'lastOutcome'], `${label}.uiState`);
  nullableString(entry.uiState.currentApp, `${label}.uiState.currentApp`, 128);
  nullableString(entry.uiState.currentPackage, `${label}.uiState.currentPackage`, 160);
  nullableString(entry.uiState.currentActivity, `${label}.uiState.currentActivity`, 160);
  stringList(entry.uiState.visibleLabels, `${label}.uiState.visibleLabels`, 32, 256);
  nullableString(entry.uiState.lastOutcome, `${label}.uiState.lastOutcome`, 64);
  stringList(entry.recentActions, `${label}.recentActions`, 16, 128);

  exactKeys(entry.expected, ['intent', 'resourceId', 'expectedState', 'oracleRule'], `${label}.expected`);
  boundedString(entry.expected.intent, `${label}.expected.intent`, 64);
  boundedString(entry.expected.resourceId, `${label}.expected.resourceId`, 128);
  boundedString(entry.expected.expectedState, `${label}.expected.expectedState`, 64);
  boundedString(entry.expected.oracleRule, `${label}.expected.oracleRule`, 160);
  const expectedAction = entry.allowedActions.find((action) => action.intent === entry.expected.intent);
  if (!expectedAction
    || !expectedAction.resourceIds.includes(entry.expected.resourceId)
    || expectedAction.expectedState !== entry.expected.expectedState) {
    throw new Error(`${label}.expected is outside the allowed actions`);
  }
}

export function validatePlannerEvaluationCorpus(value) {
  exactKeys(value, ['type', 'version', 'corpusId', 'createdAt', 'cases'], 'corpus');
  if (value.type !== 'agentenvelope.mobilePlannerEvaluationCorpus' || value.version !== 1) {
    throw new Error('planner evaluation corpus type or version is invalid');
  }
  if (!SAFE_ID.test(value.corpusId ?? '')) throw new Error('corpusId is invalid');
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) throw new Error('createdAt is invalid');
  if (!Array.isArray(value.cases) || value.cases.length < 1 || value.cases.length > 100) {
    throw new Error('corpus must contain between 1 and 100 cases');
  }
  value.cases.forEach(validateCase);
  if (new Set(value.cases.map((entry) => entry.caseId)).size !== value.cases.length) throw new Error('corpus case ids must be unique');
  return value;
}

export function plannerEvaluationCorpusDigest(source) {
  if (typeof source !== 'string') throw new Error('planner evaluation corpus source must be text');
  const normalized = source.replace(/\r\n?/g, '\n');
  return `sha256:${createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

export async function loadPlannerEvaluationCorpus(path) {
  const raw = await readFile(path, 'utf8');
  const corpus = validatePlannerEvaluationCorpus(JSON.parse(raw));
  return {
    ...corpus,
    digest: plannerEvaluationCorpusDigest(raw),
  };
}
