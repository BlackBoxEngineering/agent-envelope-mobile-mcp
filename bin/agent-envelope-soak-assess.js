#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { assessPersonaSoakReport } from '../src/persona/soak-assessment.js';

function integerEnvironment(name, fallback, minimum = 0) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be an integer of at least ${minimum}`);
  return value;
}

const reportArgument = process.argv[2]?.trim() || process.env.AE_SOAK_ASSESS_REPORT?.trim();
if (!reportArgument) throw new Error('provide a soak report path as the first argument or AE_SOAK_ASSESS_REPORT');
const reportPath = resolve(reportArgument);
const report = JSON.parse(await readFile(reportPath, 'utf8'));
const assessment = assessPersonaSoakReport(report, {
  minDurationMs: integerEnvironment('AE_SOAK_ACCEPTANCE_MIN_DURATION_MS', 2 * 60 * 60 * 1000, 1),
  minExecutedSteps: integerEnvironment('AE_SOAK_ACCEPTANCE_MIN_STEPS', 20, 1),
  maxFailedSteps: integerEnvironment('AE_SOAK_ACCEPTANCE_MAX_FAILED_STEPS', 0),
  maxSkippedSteps: integerEnvironment('AE_SOAK_ACCEPTANCE_MAX_SKIPPED_STEPS', 0),
  requiredProvider: process.env.AE_SOAK_ACCEPTANCE_PROVIDER?.trim() || 'local',
  requiredModelId: process.env.AE_SOAK_ACCEPTANCE_MODEL?.trim() || process.env.AE_LOCAL_AI_MODEL?.trim() || 'gpt-oss:20b',
  maxFallbacks: integerEnvironment('AE_SOAK_ACCEPTANCE_MAX_FALLBACKS', 0),
  minResourceSamples: integerEnvironment('AE_SOAK_ACCEPTANCE_MIN_RESOURCE_SAMPLES', 1_300, 1),
  maxResourceSampleFailures: integerEnvironment('AE_SOAK_ACCEPTANCE_MAX_RESOURCE_FAILURES', 0),
});
const assessmentPath = `${reportPath}.assessment.json`;
const temporaryPath = `${assessmentPath}.${process.pid}.${randomUUID()}.tmp`;
await writeFile(temporaryPath, `${JSON.stringify(assessment, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
await rename(temporaryPath, assessmentPath);
console.log(JSON.stringify({
  type: assessment.type,
  version: assessment.version,
  sessionId: assessment.sessionId,
  passed: assessment.passed,
  failedChecks: assessment.checks.filter((entry) => !entry.passed).map((entry) => entry.id),
  assessmentPath,
}, null, 2));
if (!assessment.passed) process.exitCode = 1;
