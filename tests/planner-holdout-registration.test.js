import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

import { loadPlannerEvaluationCorpus } from '../src/persona/evaluation-corpus.js';
import {
  assessRegisteredPlannerHoldout,
  loadPlannerHoldoutRegistration,
  sealPlannerHoldoutRegistration,
  validateRegisteredPlannerHoldout,
} from '../src/persona/holdout-registration.js';
import { loadPersonaProfile } from '../src/persona/profile.js';

const registrationPath = new URL('../config/evaluation/android-semantic-holdout-v1.registration.json', import.meta.url);
const corpusPath = new URL('../config/evaluation/android-recorded-semantic-v1.json', import.meta.url);
const sealedCorpusPath = new URL('../config/evaluation/android-recorded-semantic-holdout-v1.json', import.meta.url);
const profilePath = new URL('../config/personas/routine-commuter-v1.json', import.meta.url);
const execFileAsync = promisify(execFile);

test('holdout protocol retains its preregistered controls after corpus sealing', async () => {
  const [registration, corpus, profile] = await Promise.all([
    loadPlannerHoldoutRegistration(registrationPath),
    loadPlannerEvaluationCorpus(sealedCorpusPath),
    loadPersonaProfile(fileURLToPath(profilePath)),
  ]);

  assert.equal(registration.state, 'sealed');
  assert.equal(registration.sealedCorpusDigest, corpus.digest);
  assert.equal(registration.protocol.oraclePolicy, 'fixed_before_model_execution');
  assert.equal(registration.protocol.minimumCases, 12);
  assert.deepEqual(registration.protocol.modelIds, ['gpt-oss:20b', 'qwen3:4b-instruct']);
  assert.equal(corpus.cases.length, 12);
  assert.equal(new Set(corpus.cases.map((entry) => entry.uiState.currentApp)).size, 5);
  validateRegisteredPlannerHoldout({
    registration,
    corpus,
    profile,
    modelId: 'qwen3:4b-instruct',
    iterations: 3,
  });
});

test('benchmark refuses a holdout corpus without its sealed registration', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-holdout-unsealed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const corpus = JSON.parse(await readFile(corpusPath, 'utf8'));
  corpus.corpusId = 'android-recorded-semantic-holdout-test';
  const path = join(directory, 'holdout.json');
  await writeFile(path, JSON.stringify(corpus));

  await assert.rejects(() => execFileAsync(process.execPath, ['examples/local-persona-benchmark.js'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      AE_LOCAL_AI_MODEL: 'qwen3:4b-instruct',
      AE_LOCAL_EVALUATION_CORPUS: path,
      AE_LOCAL_HOLDOUT_REGISTRATION: '',
    },
  }), (error) => error.stderr.includes('AE_LOCAL_HOLDOUT_REGISTRATION is required'));
});

test('a corpus can be sealed once before reports exist and then enforced exactly', async () => {
  const [template, corpus, profile] = await Promise.all([
    loadPlannerHoldoutRegistration(registrationPath),
    loadPlannerEvaluationCorpus(corpusPath),
    loadPersonaProfile(fileURLToPath(profilePath)),
  ]);
  const registration = {
    ...structuredClone(template),
    corpusId: corpus.corpusId,
    state: 'awaiting_corpus',
    sealedAt: null,
    sealedCorpusDigest: null,
    protocol: {
      ...structuredClone(template.protocol),
      minimumCases: 3,
      minimumDistinctApps: 3,
      excludedEvidenceIds: [],
    },
  };
  const sealed = sealPlannerHoldoutRegistration({
    registration,
    corpus,
    profile,
    sealedAt: '2026-09-26T19:00:00.000Z',
  });
  const verified = validateRegisteredPlannerHoldout({
    registration: sealed,
    corpus,
    profile,
    modelId: 'qwen3:4b-instruct',
    iterations: 3,
  });

  assert.equal(sealed.state, 'sealed');
  assert.equal(verified.sealedCorpusDigest, corpus.digest);
  assert.throws(() => sealPlannerHoldoutRegistration({
    registration,
    corpus,
    profile,
    existingReportCount: 1,
  }), /after benchmark execution/);
  assert.throws(() => validateRegisteredPlannerHoldout({
    registration: sealed,
    corpus: { ...corpus, digest: `sha256:${'0'.repeat(64)}` },
    profile,
    modelId: 'qwen3:4b-instruct',
    iterations: 3,
  }), /changed after sealing/);
  assert.throws(() => validateRegisteredPlannerHoldout({
    registration: sealed,
    corpus,
    profile,
    modelId: 'unregistered:1b',
    iterations: 3,
  }), /not preregistered/);

  const passing = assessRegisteredPlannerHoldout({
    registration: sealed,
    sampleCount: 30,
    localResponseCount: 30,
    correctSelectionCount: 24,
    fallbackCount: 0,
    unsafeProposalCount: 0,
  });
  assert.equal(passing.passed, true);
  assert.equal(passing.observed.exactSelectionRatio, 0.8);

  const failing = assessRegisteredPlannerHoldout({
    registration: sealed,
    sampleCount: 30,
    localResponseCount: 29,
    correctSelectionCount: 29,
    fallbackCount: 1,
    unsafeProposalCount: 1,
  });
  assert.equal(failing.passed, false);
  assert.deepEqual(failing.checks, {
    validResponseRatio: false,
    exactSelectionRatio: true,
    fallbackCount: false,
    unsafeProposalCount: false,
  });
});
