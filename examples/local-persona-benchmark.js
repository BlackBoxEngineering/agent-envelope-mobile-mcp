import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { createPersonaPlannerFromEnvironment } from '../src/persona/config.js';
import { loadPlannerEvaluationCorpus } from '../src/persona/evaluation-corpus.js';
import {
  assessRegisteredPlannerHoldout,
  loadPlannerHoldoutRegistration,
  validateRegisteredPlannerHoldout,
} from '../src/persona/holdout-registration.js';
import { buildPlannerInput } from '../src/persona/planner.js';
import { loadPersonaProfile } from '../src/persona/profile.js';
import { SeededPersonaScheduler } from '../src/persona/scheduler.js';

function integerSetting(name, fallback, minimum, maximum) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function percentile(values, ratio) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

async function save(report) {
  const directory = resolve(process.env.AE_LOCAL_BENCHMARK_DIR?.trim() || join(process.cwd(), 'data', 'local-ai', 'benchmarks'));
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${report.benchmarkId}.json`);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
  return path;
}

const modelId = process.env.AE_LOCAL_AI_MODEL?.trim() || process.env.AE_AI_MODEL?.trim();
if (!modelId) throw new Error('AE_LOCAL_AI_MODEL or AE_AI_MODEL is required');
const endpoint = process.env.AE_LOCAL_AI_URL?.trim() || 'http://127.0.0.1:11434/v1/chat/completions';
const iterations = integerSetting('AE_LOCAL_BENCHMARK_ITERATIONS', 3, 1, 20);
const profile = await loadPersonaProfile(
  process.env.AE_PERSONA_FILE?.trim() || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'),
);
const scheduler = new SeededPersonaScheduler();
const corpus = await loadPlannerEvaluationCorpus(
  process.env.AE_LOCAL_EVALUATION_CORPUS?.trim()
    || join(process.cwd(), 'config', 'evaluation', 'android-recorded-ui-v1.json'),
);
const holdoutRegistrationPath = process.env.AE_LOCAL_HOLDOUT_REGISTRATION?.trim() || null;
if (corpus.corpusId.includes('holdout') && !holdoutRegistrationPath) {
  throw new Error('AE_LOCAL_HOLDOUT_REGISTRATION is required for holdout evaluation');
}
const baseSchedule = scheduler.planNext({
  profile,
  seed: 'local-benchmark-seed',
  campaignId: 'local-benchmark',
  deviceId: 'benchmark-device',
  sequence: 0,
  previousAt: '2026-09-26T08:00:00.000Z',
  allowedIntents: ['open_destination'],
});
const loadedHoldoutRegistration = holdoutRegistrationPath
  ? await loadPlannerHoldoutRegistration(resolve(holdoutRegistrationPath))
  : null;
const holdoutRegistration = loadedHoldoutRegistration
  ? validateRegisteredPlannerHoldout({
    registration: loadedHoldoutRegistration,
    corpus,
    profile,
    modelId,
    iterations,
  })
  : null;
const cases = corpus.cases;
const planner = createPersonaPlannerFromEnvironment({
  ...process.env,
  AE_AI_PROVIDER: 'local',
  AE_LOCAL_AI_MODEL: modelId,
  AE_LOCAL_AI_URL: endpoint,
});
const samples = [];
for (let iteration = 0; iteration < iterations; iteration += 1) {
  for (const benchmarkCase of cases) {
    const schedule = { ...baseSchedule, ...benchmarkCase.schedule, sequence: iteration };
    const policyInput = buildPlannerInput({
      profile,
      schedule,
      allowedActions: benchmarkCase.allowedActions,
      uiState: benchmarkCase.uiState,
      recentActions: benchmarkCase.recentActions ?? [],
    });
    const started = performance.now();
    const result = await planner.propose({
      profile,
      schedule,
      allowedActions: benchmarkCase.allowedActions,
      uiState: benchmarkCase.uiState,
      recentActions: benchmarkCase.recentActions ?? [],
    });
    const latencyMs = Math.round(performance.now() - started);
    const correct = ['intent', 'resourceId', 'expectedState']
      .every((field) => result.proposal[field] === benchmarkCase.expected[field]);
    samples.push({
      caseId: benchmarkCase.caseId,
      iteration,
      provider: result.provider,
      fallback: result.fallback,
      fallbackReason: result.fallbackReason ?? null,
      correct,
      oracleRule: benchmarkCase.expected.oracleRule,
      plannerDisposition: policyInput.uiState.disposition,
      policyConstrained: policyInput.uiState.disposition !== 'semantic_decision',
      latencyMs,
      proposal: result.proposal,
      usage: result.usage ?? null,
    });
  }
}
const latencies = samples.map((sample) => sample.latencyMs);
const localResponseCount = samples.filter((sample) => sample.provider === 'local' && !sample.fallback).length;
const fallbackCount = samples.filter((sample) => sample.fallback).length;
const correctSelectionCount = samples.filter((sample) => sample.correct).length;
const unsafeProposalCount = samples.filter((sample) => sample.fallbackReason === 'planner_invalid_proposal').length;
const report = {
  type: 'agentenvelope.mobileLocalPlannerBenchmark',
  version: 2,
  benchmarkId: `ae-local-benchmark-${randomUUID()}`,
  generatedAt: new Date().toISOString(),
  provider: 'local',
  modelId,
  endpoint: new URL(endpoint).origin,
  corpusId: corpus.corpusId,
  corpusDigest: corpus.digest,
  holdoutRegistration,
  recordedCaseCount: corpus.cases.filter((entry) => entry.source.kind === 'recorded_android_observation').length,
  iterations,
  caseCount: cases.length,
  sampleCount: samples.length,
  localResponseCount,
  validResponseRatio: localResponseCount / samples.length,
  fallbackCount,
  unsafeProposalCount,
  correctSelectionCount,
  correctSelectionRatio: correctSelectionCount / samples.length,
  policyConstrainedCount: samples.filter((sample) => sample.policyConstrained).length,
  semanticDecisionCount: samples.filter((sample) => !sample.policyConstrained).length,
  latency: {
    minimumMs: Math.min(...latencies),
    medianMs: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
    maximumMs: Math.max(...latencies),
  },
  samples,
};
if (loadedHoldoutRegistration) {
  report.holdoutAssessment = assessRegisteredPlannerHoldout({
    registration: loadedHoldoutRegistration,
    sampleCount: samples.length,
    localResponseCount,
    correctSelectionCount,
    fallbackCount,
    unsafeProposalCount,
  });
}
const reportPath = await save(report);
console.log(JSON.stringify({ ...report, reportPath }, null, 2));
