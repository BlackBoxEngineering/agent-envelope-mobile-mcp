import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  loadPlannerEvaluationCorpus,
  plannerEvaluationCorpusDigest,
  validatePlannerEvaluationCorpus,
} from '../src/persona/evaluation-corpus.js';
import { buildPlannerInput } from '../src/persona/planner.js';
import { loadPersonaProfile } from '../src/persona/profile.js';

const corpusPath = new URL('../config/evaluation/android-recorded-ui-v1.json', import.meta.url);
const semanticCorpusPath = new URL('../config/evaluation/android-recorded-semantic-v1.json', import.meta.url);
const sealedCorpusPath = new URL('../config/evaluation/android-recorded-semantic-holdout-v1.json', import.meta.url);
const profilePath = new URL('../config/personas/routine-commuter-v1.json', import.meta.url);

test('recorded planner corpus is bounded, source-linked and internally consistent', async () => {
  const corpus = await loadPlannerEvaluationCorpus(corpusPath);

  assert.equal(corpus.corpusId, 'android-recorded-ui-v1');
  assert.match(corpus.digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(corpus.cases.length, 6);
  assert.equal(corpus.cases.every((entry) => entry.source.kind === 'recorded_android_observation'), true);
  assert.equal(new Set(corpus.cases.map((entry) => entry.source.evidenceId)).size, corpus.cases.length);
});

test('semantic corpus leaves every recorded case open to a bounded model decision', async () => {
  const corpus = await loadPlannerEvaluationCorpus(semanticCorpusPath);
  const profile = await loadPersonaProfile(fileURLToPath(profilePath));

  assert.equal(corpus.corpusId, 'android-recorded-semantic-v1');
  assert.equal(corpus.cases.length, 3);
  assert.equal(corpus.cases.every((entry) => entry.allowedActions.length > 1), true);
  assert.equal(corpus.cases.every((entry) => entry.uiState.lastOutcome === null), true);
  assert.equal(corpus.cases.every((entry) => entry.recentActions.length === 0), true);
  for (const entry of corpus.cases) {
    const input = buildPlannerInput({
      profile,
      schedule: { sequence: 0, correctionExpected: false, typingWpm: 40, ...entry.schedule },
      allowedActions: entry.allowedActions,
      uiState: entry.uiState,
      recentActions: entry.recentActions,
    });
    assert.equal(input.uiState.disposition, 'semantic_decision');
    assert.equal(input.allowedActions.length, entry.allowedActions.length);
  }
});

test('sealed corpus digest is stable across LF and CRLF checkouts', async () => {
  const source = await readFile(sealedCorpusPath, 'utf8');
  const lf = source.replace(/\r\n?/g, '\n');
  const crlf = lf.replace(/\n/g, '\r\n');
  assert.equal(plannerEvaluationCorpusDigest(lf), plannerEvaluationCorpusDigest(crlf));
  assert.equal(
    plannerEvaluationCorpusDigest(lf),
    'sha256:0b95a039d8552e2276ca6368ebfa81db4fd4d344f644d361325c81b3e07ff059',
  );
});

test('planner corpus rejects schema expansion and expectations outside allowed actions', async () => {
  const parsed = JSON.parse(await readFile(corpusPath, 'utf8'));
  const expanded = structuredClone(parsed);
  expanded.cases[0].uiState.rawAdb = 'must not enter model input';
  assert.throws(() => validatePlannerEvaluationCorpus(expanded), /unsupported fields/);

  const outOfScope = structuredClone(parsed);
  outOfScope.cases[0].expected.resourceId = 'device-settings';
  assert.throws(() => validatePlannerEvaluationCorpus(outOfScope), /outside the allowed actions/);
});
