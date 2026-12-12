import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { recordedHoldoutCase, validateCollectedHoldout, visibleLabelsFromUiHierarchy } from '../src/persona/holdout-collection.js';

const ACTIONS = [
  { intent: 'capture_state', resourceIds: ['ui-state-v1'], expectedState: 'state_observed' },
  { intent: 'open_destination', resourceIds: ['home'], expectedState: 'browser_visible' },
];

function target(caseId = 'holdout-browser') {
  return {
    caseId,
    expectedPackages: ['com.android.chrome'],
    schedule: { preferredIntent: 'open_destination', interrupted: false },
    allowedActions: ACTIONS,
    expected: {
      intent: 'capture_state', resourceId: 'ui-state-v1', expectedState: 'state_observed',
      oracleRule: 'verify the visible destination before repeating it',
    },
  };
}

test('holdout collection extracts bounded unique visible text and descriptions', () => {
  const xml = '<hierarchy><node text="Example &amp; Test" content-desc="Browser"/><node text="Example &amp; Test" content-desc=""/></hierarchy>';
  assert.deepEqual(visibleLabelsFromUiHierarchy(xml), ['Example & Test', 'Browser']);
  assert.throws(() => visibleLabelsFromUiHierarchy(xml, 0), /limit is invalid/);
});

test('holdout collection builds a source-linked case from retained observer evidence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ae-holdout-collection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundleRef = 'campaign-demo-1/device-01/ae-action-1234567890abcdef/ae-evidence-1234567890abcdef';
  const directory = join(root, ...bundleRef.split('/'));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, '01-ui-hierarchy.xml'), '<hierarchy><node package="com.android.chrome" text="Example Domain" content-desc="Browser"/></hierarchy>');
  const entry = await recordedHoldoutCase({
    target: target(),
    evidenceDirectory: root,
    result: {
      admitted: true,
      passed: true,
      evidence: {
        outcome: 'passed',
        evidenceId: 'ae-evidence-1234567890abcdef',
        observed: {
          currentApp: 'browser', currentPackage: 'com.android.chrome', currentActivity: '.Main', apiLevel: '35',
        },
        artifactBundle: {
          bundleRef,
          artifacts: [{ kind: 'ui-hierarchy', file: '01-ui-hierarchy.xml', sha256: `sha256:${'1'.repeat(64)}` }],
        },
      },
    },
  });
  assert.equal(entry.uiState.currentApp, 'browser');
  assert.deepEqual(entry.uiState.visibleLabels, ['Example Domain', 'Browser']);
  assert.equal(entry.uiState.lastOutcome, null);
  assert.deepEqual(entry.recentActions, []);
});

test('holdout collection rejects duplicate states and policy-constrained cases', () => {
  const profile = {
    personaId: 'routine-commuter', displayName: 'Routine commuter', activityWeights: { browsing: 1 },
    behaviour: { typingWpm: { min: 30, max: 45 } },
  };
  const registration = {
    corpusId: 'holdout-test',
    protocol: {
      minimumCases: 2, minimumDistinctApps: 1, requiredDecisionScope: 'semantic_decision', excludedEvidenceIds: [],
    },
  };
  const base = {
    caseId: 'case-one',
    source: { kind: 'recorded_android_observation', evidenceId: 'ae-evidence-1111111111111111', androidApiLevel: 35, uiHierarchyHash: `sha256:${'1'.repeat(64)}` },
    schedule: { preferredIntent: 'open_destination', interrupted: false },
    allowedActions: ACTIONS,
    uiState: { currentApp: 'browser', currentPackage: 'com.android.chrome', currentActivity: '.Main', visibleLabels: ['Example'], lastOutcome: null },
    recentActions: [],
    expected: { intent: 'capture_state', resourceId: 'ui-state-v1', expectedState: 'state_observed', oracleRule: 'verify before repeating the destination' },
  };
  const corpus = {
    type: 'agentenvelope.mobilePlannerEvaluationCorpus', version: 1, corpusId: 'holdout-test',
    createdAt: '2026-09-26T20:00:00.000Z',
    cases: [base, {
      ...structuredClone(base), caseId: 'case-two',
      source: { ...base.source, evidenceId: 'ae-evidence-2222222222222222' },
    }],
  };
  assert.throws(() => validateCollectedHoldout({ corpus, registration, profile }), /unique retained hierarchy hashes/);
  corpus.cases[1].source.uiHierarchyHash = `sha256:${'2'.repeat(64)}`;
  corpus.cases[1].uiState.lastOutcome = 'passed';
  assert.throws(() => validateCollectedHoldout({ corpus, registration, profile }), /policy constrained/);
});
