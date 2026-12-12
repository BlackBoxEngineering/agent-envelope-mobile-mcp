import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

import { validatePlannerEvaluationCorpus } from './evaluation-corpus.js';
import { buildPlannerInput } from './planner.js';

const PACKAGE_APPS = new Map([
  ['com.android.chrome', 'browser'],
  ['com.google.android.apps.maps', 'maps'],
  ['com.google.android.apps.messaging', 'messages'],
  ['com.android.settings', 'settings'],
  ['com.google.android.apps.nexuslauncher', 'launcher'],
  ['com.android.launcher3', 'launcher'],
]);

function decodeXml(value) {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

export function visibleLabelsFromUiHierarchy(uiHierarchy, maximum = 32) {
  if (typeof uiHierarchy !== 'string') throw new Error('UI hierarchy must be text');
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 32) throw new Error('visible-label limit is invalid');
  const labels = [];
  const seen = new Set();
  for (const node of uiHierarchy.matchAll(/<node\b[^>]*>/gi)) {
    for (const attribute of ['text', 'content-desc']) {
      const raw = node[0].match(new RegExp(`\\b${attribute}="([^"]*)"`, 'i'))?.[1] ?? '';
      const label = decodeXml(raw).replace(/\s+/g, ' ').trim().slice(0, 256);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      labels.push(label);
      if (labels.length === maximum) return labels;
    }
  }
  return labels;
}

function evidenceBundlePath(evidenceDirectory, bundleRef, file) {
  const root = resolve(evidenceDirectory);
  const path = resolve(root, ...bundleRef.split('/'), file);
  if (path !== root && !path.startsWith(`${root}${sep}`)) throw new Error('evidence artifact resolved outside its root');
  return path;
}

export async function recordedHoldoutCase({ target, result, evidenceDirectory }) {
  if (!result?.admitted || !result?.passed || result.evidence?.outcome !== 'passed') {
    throw new Error(`governed capture did not pass for ${target?.caseId ?? 'unknown target'}`);
  }
  const evidence = result.evidence;
  const observed = evidence.observed;
  const bundle = evidence.artifactBundle;
  const uiArtifact = bundle?.artifacts?.find((artifact) => artifact.kind === 'ui-hierarchy');
  if (!uiArtifact || !bundle?.bundleRef) throw new Error(`UI hierarchy evidence is missing for ${target.caseId}`);
  if (!target.expectedPackages.includes(observed.currentPackage)) {
    throw new Error(`${target.caseId} reached unexpected package ${observed.currentPackage ?? 'none'}`);
  }
  const uiHierarchy = await readFile(
    evidenceBundlePath(evidenceDirectory, bundle.bundleRef, uiArtifact.file),
    'utf8',
  );
  const visibleLabels = visibleLabelsFromUiHierarchy(uiHierarchy);
  if (!visibleLabels.length) throw new Error(`${target.caseId} produced no visible UI labels`);
  const apiLevel = Number(observed.apiLevel);
  const currentApp = PACKAGE_APPS.get(observed.currentPackage) ?? observed.currentApp ?? observed.currentPackage;
  return {
    caseId: target.caseId,
    source: {
      kind: 'recorded_android_observation',
      evidenceId: evidence.evidenceId,
      androidApiLevel: apiLevel,
      uiHierarchyHash: uiArtifact.sha256,
    },
    schedule: structuredClone(target.schedule),
    allowedActions: structuredClone(target.allowedActions),
    uiState: {
      currentApp,
      currentPackage: observed.currentPackage,
      currentActivity: observed.currentActivity,
      visibleLabels,
      lastOutcome: null,
    },
    recentActions: [],
    expected: structuredClone(target.expected),
  };
}

export function validateCollectedHoldout({ corpus, registration, profile }) {
  validatePlannerEvaluationCorpus(corpus);
  if (corpus.corpusId !== registration.corpusId) throw new Error('collected corpus id does not match registration');
  if (corpus.cases.length < registration.protocol.minimumCases) throw new Error('collected corpus has too few cases');
  const evidenceIds = corpus.cases.map((entry) => entry.source.evidenceId);
  if (new Set(evidenceIds).size !== evidenceIds.length) throw new Error('collected evidence ids are not unique');
  const excluded = new Set(registration.protocol.excludedEvidenceIds);
  if (evidenceIds.some((id) => excluded.has(id))) throw new Error('collected corpus reuses excluded development evidence');
  const hierarchyHashes = corpus.cases.map((entry) => entry.source.uiHierarchyHash);
  if (hierarchyHashes.some((hash) => hash === null) || new Set(hierarchyHashes).size !== hierarchyHashes.length) {
    throw new Error('collected UI states must have unique retained hierarchy hashes');
  }
  const apps = new Set(corpus.cases.map((entry) => entry.uiState.currentApp));
  if (apps.size < registration.protocol.minimumDistinctApps) throw new Error('collected corpus has too few distinct apps');
  for (const entry of corpus.cases) {
    const plannerInput = buildPlannerInput({
      profile,
      schedule: { sequence: 0, correctionExpected: false, typingWpm: 40, ...entry.schedule },
      allowedActions: entry.allowedActions,
      uiState: entry.uiState,
      recentActions: entry.recentActions,
    });
    if (plannerInput.uiState.disposition !== registration.protocol.requiredDecisionScope) {
      throw new Error(`collected case is policy constrained: ${entry.caseId}`);
    }
  }
  return corpus;
}
