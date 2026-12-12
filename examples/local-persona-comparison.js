import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const REPORT_TYPE = 'agentenvelope.mobileLocalPlannerBenchmark';

function requiredSetting(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function boundedModelId(value, name) {
  if (!/^[a-zA-Z0-9_.:/-]{1,128}$/.test(value)) throw new Error(`${name} is invalid`);
  return value;
}

function validBenchmark(report, modelId) {
  const validDecisionCounts = report?.version === 1 || (
    Number.isSafeInteger(report.policyConstrainedCount)
    && report.policyConstrainedCount >= 0
    && Number.isSafeInteger(report.semanticDecisionCount)
    && report.semanticDecisionCount >= 0
    && report.policyConstrainedCount + report.semanticDecisionCount === report.sampleCount
  );
  return report?.type === REPORT_TYPE
    && [1, 2].includes(report.version)
    && report.modelId === modelId
    && Number.isSafeInteger(report.sampleCount)
    && report.sampleCount > 0
    && Number.isSafeInteger(report.localResponseCount)
    && Number.isSafeInteger(report.fallbackCount)
    && Number.isFinite(report.correctSelectionRatio)
    && Number.isFinite(report.latency?.medianMs)
    && Number.isFinite(report.latency?.p95Ms)
    && validDecisionCounts
    && (report.version === 1 || (typeof report.corpusId === 'string' && /^sha256:[a-f0-9]{64}$/.test(report.corpusDigest ?? '')))
    && !Number.isNaN(Date.parse(report.generatedAt));
}

async function newestBenchmark(directory, modelId, corpusId = null) {
  const candidates = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const report = JSON.parse(await readFile(join(directory, entry.name), 'utf8'));
      if (validBenchmark(report, modelId) && (!corpusId || report.corpusId === corpusId)) candidates.push(report);
    } catch {
      // Ignore unrelated or incomplete files in the ignored evidence directory.
    }
  }
  candidates.sort((left, right) => Date.parse(right.generatedAt) - Date.parse(left.generatedAt));
  if (!candidates.length) {
    const corpus = corpusId ? ` on corpus ${corpusId}` : '';
    throw new Error(`no valid benchmark report found for ${modelId}${corpus}`);
  }
  return candidates[0];
}

async function ollamaModels(endpoint) {
  const url = new URL('/api/tags', endpoint);
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error('local model metadata request was rejected');
  const body = await response.json();
  if (!Array.isArray(body?.models)) throw new Error('local model metadata response is invalid');
  return body.models;
}

function metadata(models, modelId) {
  const model = models.find((item) => item?.name === modelId || item?.model === modelId);
  if (!model || !Number.isSafeInteger(model.size) || model.size <= 0 || typeof model.digest !== 'string') {
    throw new Error(`local model metadata is unavailable for ${modelId}`);
  }
  return {
    modelId,
    digest: model.digest,
    sizeBytes: model.size,
    parameterSize: model.details?.parameter_size ?? null,
    quantization: model.details?.quantization_level ?? null,
    format: model.details?.format ?? null,
  };
}

function summary(report, model) {
  const responseEligible = report.localResponseCount === report.sampleCount
    && report.fallbackCount === 0
    && (report.unsafeProposalCount ?? 0) === 0;
  const registeredHoldout = report.holdoutAssessment && typeof report.holdoutAssessment.passed === 'boolean';
  const eligible = responseEligible && (registeredHoldout
    ? report.holdoutAssessment.passed
    : report.correctSelectionRatio === 1);
  return {
    benchmarkId: report.benchmarkId,
    generatedAt: report.generatedAt,
    corpusId: report.corpusId ?? 'legacy-inline-v1',
    corpusDigest: report.corpusDigest ?? null,
    ...model,
    sampleCount: report.sampleCount,
    localResponseCount: report.localResponseCount,
    fallbackCount: report.fallbackCount,
    correctSelectionRatio: report.correctSelectionRatio,
    policyConstrainedCount: report.policyConstrainedCount ?? null,
    semanticDecisionCount: report.semanticDecisionCount ?? null,
    qualityGate: registeredHoldout ? 'registered_holdout' : 'exact_selection',
    latency: {
      medianMs: report.latency.medianMs,
      p95Ms: report.latency.p95Ms,
    },
    eligible,
  };
}

async function save(directory, report) {
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${report.comparisonId}.json`);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
  return path;
}

const directory = resolve(process.env.AE_LOCAL_BENCHMARK_DIR?.trim() || join(process.cwd(), 'data', 'local-ai', 'benchmarks'));
const baselineModelId = boundedModelId(requiredSetting('AE_LOCAL_BASELINE_MODEL'), 'AE_LOCAL_BASELINE_MODEL');
const candidateModelId = boundedModelId(requiredSetting('AE_LOCAL_CANDIDATE_MODEL'), 'AE_LOCAL_CANDIDATE_MODEL');
if (baselineModelId === candidateModelId) throw new Error('baseline and candidate models must differ');
const comparisonCorpusId = process.env.AE_LOCAL_COMPARISON_CORPUS_ID?.trim() || null;
if (comparisonCorpusId && !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(comparisonCorpusId)) {
  throw new Error('AE_LOCAL_COMPARISON_CORPUS_ID is invalid');
}
const endpoint = process.env.AE_LOCAL_AI_URL?.trim() || 'http://127.0.0.1:11434/v1/chat/completions';
const [baselineReport, candidateReport, models] = await Promise.all([
  newestBenchmark(directory, baselineModelId, comparisonCorpusId),
  newestBenchmark(directory, candidateModelId, comparisonCorpusId),
  ollamaModels(endpoint),
]);
const baseline = summary(baselineReport, metadata(models, baselineModelId));
const candidate = summary(candidateReport, metadata(models, candidateModelId));
const sizeReductionRatio = 1 - (candidate.sizeBytes / baseline.sizeBytes);
const medianSpeedRatio = baseline.latency.medianMs / candidate.latency.medianMs;
const p95SpeedRatio = baseline.latency.p95Ms / candidate.latency.p95Ms;
const sameCorpus = baseline.corpusId === candidate.corpusId && baseline.corpusDigest === candidate.corpusDigest;
const sameDecisionScope = baseline.policyConstrainedCount === candidate.policyConstrainedCount
  && baseline.semanticDecisionCount === candidate.semanticDecisionCount;
const candidateQualityNoWorse = candidate.correctSelectionRatio >= baseline.correctSelectionRatio;
const candidateLatencyNoSlower = candidate.latency.medianMs <= baseline.latency.medianMs
  && candidate.latency.p95Ms <= baseline.latency.p95Ms;
const candidatePreferred = candidate.eligible
  && sameCorpus
  && sameDecisionScope
  && candidate.sizeBytes < baseline.sizeBytes
  && candidateQualityNoWorse
  && (!baseline.eligible || candidateLatencyNoSlower);
const report = {
  type: 'agentenvelope.mobileLocalPlannerComparison',
  version: 1,
  comparisonId: `ae-local-comparison-${randomUUID()}`,
  generatedAt: new Date().toISOString(),
  baseline,
  candidate,
  deltas: {
    sizeReductionRatio,
    medianSpeedRatio,
    p95SpeedRatio,
  },
  decision: {
    recommendation: candidatePreferred ? 'candidate_preferred_for_android_trial' : 'retain_baseline',
    selectedModelId: candidatePreferred ? candidateModelId : baselineModelId,
    criteria: {
      bothEligible: baseline.eligible && candidate.eligible,
      baselineEligible: baseline.eligible,
      candidateEligible: candidate.eligible,
      sameCorpus,
      sameDecisionScope,
      candidateQualityNoWorse,
      candidateSmaller: candidate.sizeBytes < baseline.sizeBytes,
      candidateMedianNoSlower: candidate.latency.medianMs <= baseline.latency.medianMs,
      candidateP95NoSlower: candidate.latency.p95Ms <= baseline.latency.p95Ms,
    },
  },
};
const reportPath = await save(directory, report);
console.log(JSON.stringify({ ...report, reportPath }, null, 2));
