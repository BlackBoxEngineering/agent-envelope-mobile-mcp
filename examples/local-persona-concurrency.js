import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { createPersonaPlannerFromEnvironment } from '../src/persona/config.js';
import { loadPlannerEvaluationCorpus } from '../src/persona/evaluation-corpus.js';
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
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

async function save(report) {
  const directory = resolve(process.env.AE_LOCAL_CONCURRENCY_REPORT_DIR?.trim()
    || join(process.cwd(), 'data', 'local-ai', 'concurrency'));
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${report.trialId}.json`);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
  return path;
}

const modelId = process.env.AE_LOCAL_AI_MODEL?.trim() || process.env.AE_AI_MODEL?.trim();
if (!modelId) throw new Error('AE_LOCAL_AI_MODEL or AE_AI_MODEL is required');
const endpoint = process.env.AE_LOCAL_AI_URL?.trim() || 'http://127.0.0.1:11434/v1/chat/completions';
const deviceCount = integerSetting('AE_LOCAL_CONCURRENT_DEVICES', 2, 2, 20);
const rounds = integerSetting('AE_LOCAL_CONCURRENCY_ROUNDS', 3, 1, 20);
const declaredServerParallelism = integerSetting('AE_LOCAL_SERVER_PARALLELISM', 1, 1, 20);
const profile = await loadPersonaProfile(
  process.env.AE_PERSONA_FILE?.trim() || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'),
);
const corpus = await loadPlannerEvaluationCorpus(
  process.env.AE_LOCAL_EVALUATION_CORPUS?.trim()
    || join(process.cwd(), 'config', 'evaluation', 'android-recorded-ui-v1.json'),
);
if (corpus.corpusId.includes('holdout')) throw new Error('holdout corpora cannot be used for concurrency tuning');
const planner = createPersonaPlannerFromEnvironment({
  ...process.env,
  AE_AI_PROVIDER: 'local',
  AE_LOCAL_AI_MODEL: modelId,
  AE_LOCAL_AI_URL: endpoint,
});
const scheduler = new SeededPersonaScheduler();
const samples = [];
const roundWallMs = [];
const trialStarted = performance.now();
for (let round = 0; round < rounds; round += 1) {
  const roundStarted = performance.now();
  const results = await Promise.all(Array.from({ length: deviceCount }, async (_, deviceIndex) => {
    const deviceId = `virtual-device-${String(deviceIndex + 1).padStart(2, '0')}`;
    const benchmarkCase = corpus.cases[(round * deviceCount + deviceIndex) % corpus.cases.length];
    const baseSchedule = scheduler.planNext({
      profile,
      seed: `local-concurrency:${deviceId}`,
      campaignId: 'local-concurrency',
      deviceId,
      sequence: round,
      previousAt: '2026-09-26T08:00:00.000Z',
      allowedIntents: ['open_destination'],
    });
    const schedule = { ...baseSchedule, ...benchmarkCase.schedule, sequence: round };
    const policyInput = buildPlannerInput({
      profile,
      schedule,
      allowedActions: benchmarkCase.allowedActions,
      uiState: benchmarkCase.uiState,
      recentActions: benchmarkCase.recentActions,
    });
    const started = performance.now();
    const result = await planner.propose({
      profile,
      schedule,
      allowedActions: benchmarkCase.allowedActions,
      uiState: benchmarkCase.uiState,
      recentActions: benchmarkCase.recentActions,
    });
    const latencyMs = Math.round(performance.now() - started);
    const correct = ['intent', 'resourceId', 'expectedState']
      .every((field) => result.proposal[field] === benchmarkCase.expected[field]);
    return {
      deviceId,
      round,
      caseId: benchmarkCase.caseId,
      plannerDisposition: policyInput.uiState.disposition,
      policyConstrained: policyInput.uiState.disposition !== 'semantic_decision',
      provider: result.provider,
      fallback: result.fallback,
      fallbackReason: result.fallbackReason ?? null,
      correct,
      latencyMs,
      proposal: result.proposal,
    };
  }));
  samples.push(...results);
  roundWallMs.push(Math.round(performance.now() - roundStarted));
}
const totalWallMs = Math.round(performance.now() - trialStarted);
const latencies = samples.map((sample) => sample.latencyMs);
const report = {
  type: 'agentenvelope.mobileLocalPlannerConcurrencyTrial',
  version: 1,
  trialId: `ae-local-concurrency-${randomUUID()}`,
  generatedAt: new Date().toISOString(),
  executionMode: 'planner_only_virtual_devices',
  androidExecution: false,
  governanceExecution: false,
  provider: 'local',
  modelId,
  endpoint: new URL(endpoint).origin,
  corpusId: corpus.corpusId,
  corpusDigest: corpus.digest,
  deviceCount,
  declaredServerParallelism,
  rounds,
  requestCount: samples.length,
  localResponseCount: samples.filter((sample) => sample.provider === 'local' && !sample.fallback).length,
  fallbackCount: samples.filter((sample) => sample.fallback).length,
  correctSelectionCount: samples.filter((sample) => sample.correct).length,
  policyConstrainedCount: samples.filter((sample) => sample.policyConstrained).length,
  semanticDecisionCount: samples.filter((sample) => !sample.policyConstrained).length,
  totalWallMs,
  throughputPerSecond: totalWallMs > 0 ? samples.length / (totalWallMs / 1_000) : null,
  latency: {
    minimumMs: Math.min(...latencies),
    medianMs: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
    maximumMs: Math.max(...latencies),
  },
  roundWallMs,
  samples,
};
const reportPath = await save(report);
console.log(JSON.stringify({ ...report, reportPath }, null, 2));
