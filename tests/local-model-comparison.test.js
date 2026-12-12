import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);

function benchmark({ benchmarkId, modelId, generatedAt, medianMs, p95Ms, correctSelectionRatio = 1, holdoutPassed = null }) {
  const report = {
    type: 'agentenvelope.mobileLocalPlannerBenchmark',
    version: 2,
    benchmarkId,
    generatedAt,
    modelId,
    corpusId: 'android-recorded-ui-v1',
    corpusDigest: `sha256:${'1'.repeat(64)}`,
    sampleCount: 9,
    localResponseCount: 9,
    fallbackCount: 0,
    correctSelectionRatio,
    policyConstrainedCount: 6,
    semanticDecisionCount: 3,
    latency: { medianMs, p95Ms },
  };
  if (holdoutPassed !== null) report.holdoutAssessment = { passed: holdoutPassed };
  return report;
}

test('local comparison selects a smaller no-slower eligible candidate and retains its report', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-local-comparison-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'baseline.json'), JSON.stringify(benchmark({
    benchmarkId: 'baseline-new',
    modelId: 'baseline:20b',
    generatedAt: '2026-09-26T12:00:00.000Z',
    medianMs: 2_000,
    p95Ms: 5_000,
  })));
  await writeFile(join(directory, 'baseline-old.json'), JSON.stringify(benchmark({
    benchmarkId: 'baseline-old',
    modelId: 'baseline:20b',
    generatedAt: '2026-09-25T12:00:00.000Z',
    medianMs: 9_000,
    p95Ms: 10_000,
  })));
  await writeFile(join(directory, 'candidate.json'), JSON.stringify(benchmark({
    benchmarkId: 'candidate-new',
    modelId: 'candidate:4b',
    generatedAt: '2026-09-26T12:01:00.000Z',
    medianMs: 800,
    p95Ms: 1_500,
  })));
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/tags');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ models: [
      { name: 'baseline:20b', size: 14_000, digest: 'baseline-digest', details: { parameter_size: '20B', quantization_level: 'Q4', format: 'gguf' } },
      { name: 'candidate:4b', size: 2_800, digest: 'candidate-digest', details: { parameter_size: '4B', quantization_level: 'Q4', format: 'gguf' } },
    ] }));
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const { stdout } = await execFileAsync(process.execPath, ['examples/local-persona-comparison.js'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      AE_LOCAL_BENCHMARK_DIR: directory,
      AE_LOCAL_BASELINE_MODEL: 'baseline:20b',
      AE_LOCAL_CANDIDATE_MODEL: 'candidate:4b',
      AE_LOCAL_COMPARISON_CORPUS_ID: 'android-recorded-ui-v1',
      AE_LOCAL_AI_URL: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    },
  });
  const result = JSON.parse(stdout);

  assert.equal(result.baseline.benchmarkId, 'baseline-new');
  assert.equal(result.decision.selectedModelId, 'candidate:4b');
  assert.equal(result.decision.recommendation, 'candidate_preferred_for_android_trial');
  assert.equal(result.decision.criteria.sameDecisionScope, true);
  assert.equal(result.decision.criteria.candidateQualityNoWorse, true);
  assert.equal(result.candidate.policyConstrainedCount, 6);
  assert.equal(result.candidate.semanticDecisionCount, 3);
  assert.equal(result.deltas.sizeReductionRatio, 0.8);
  assert.equal(result.deltas.medianSpeedRatio, 2.5);
  assert.equal(JSON.parse(await readFile(result.reportPath, 'utf8')).comparisonId, result.comparisonId);
});

test('local comparison selects an eligible candidate when the baseline fails quality', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-local-comparison-quality-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'baseline.json'), JSON.stringify(benchmark({
    benchmarkId: 'baseline-failed-quality',
    modelId: 'baseline:20b',
    generatedAt: '2026-09-26T12:00:00.000Z',
    medianMs: 9_000,
    p95Ms: 14_000,
    correctSelectionRatio: 2 / 3,
  })));
  await writeFile(join(directory, 'candidate.json'), JSON.stringify(benchmark({
    benchmarkId: 'candidate-passed-quality',
    modelId: 'candidate:4b',
    generatedAt: '2026-09-26T12:01:00.000Z',
    medianMs: 1_100,
    p95Ms: 1_400,
  })));
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/tags');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ models: [
      { name: 'baseline:20b', size: 14_000, digest: 'baseline-digest', details: {} },
      { name: 'candidate:4b', size: 2_800, digest: 'candidate-digest', details: {} },
    ] }));
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const { stdout } = await execFileAsync(process.execPath, ['examples/local-persona-comparison.js'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      AE_LOCAL_BENCHMARK_DIR: directory,
      AE_LOCAL_BASELINE_MODEL: 'baseline:20b',
      AE_LOCAL_CANDIDATE_MODEL: 'candidate:4b',
      AE_LOCAL_AI_URL: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    },
  });
  const result = JSON.parse(stdout);

  assert.equal(result.baseline.eligible, false);
  assert.equal(result.candidate.eligible, true);
  assert.equal(result.decision.recommendation, 'candidate_preferred_for_android_trial');
  assert.equal(result.decision.selectedModelId, 'candidate:4b');
});

test('local comparison uses the registered holdout assessment instead of requiring perfect selection', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-local-comparison-holdout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'baseline.json'), JSON.stringify(benchmark({
    benchmarkId: 'baseline-passed-holdout',
    modelId: 'baseline:20b',
    generatedAt: '2026-09-26T12:00:00.000Z',
    medianMs: 2_000,
    p95Ms: 3_000,
    correctSelectionRatio: 11 / 12,
    holdoutPassed: true,
  })));
  await writeFile(join(directory, 'candidate.json'), JSON.stringify(benchmark({
    benchmarkId: 'candidate-failed-holdout',
    modelId: 'candidate:4b',
    generatedAt: '2026-09-26T12:01:00.000Z',
    medianMs: 1_200,
    p95Ms: 1_400,
    correctSelectionRatio: 3 / 4,
    holdoutPassed: false,
  })));
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/tags');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ models: [
      { name: 'baseline:20b', size: 14_000, digest: 'baseline-digest', details: {} },
      { name: 'candidate:4b', size: 2_800, digest: 'candidate-digest', details: {} },
    ] }));
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const { stdout } = await execFileAsync(process.execPath, ['examples/local-persona-comparison.js'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      AE_LOCAL_BENCHMARK_DIR: directory,
      AE_LOCAL_BASELINE_MODEL: 'baseline:20b',
      AE_LOCAL_CANDIDATE_MODEL: 'candidate:4b',
      AE_LOCAL_COMPARISON_CORPUS_ID: 'android-recorded-ui-v1',
      AE_LOCAL_AI_URL: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    },
  });
  const result = JSON.parse(stdout);

  assert.equal(result.baseline.qualityGate, 'registered_holdout');
  assert.equal(result.baseline.eligible, true);
  assert.equal(result.candidate.eligible, false);
  assert.equal(result.decision.recommendation, 'retain_baseline');
  assert.equal(result.decision.selectedModelId, 'baseline:20b');
});
