#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { runAdversarialAssuranceSuite } from '../src/assurance/adversarial-suite.js';

const report = await runAdversarialAssuranceSuite();
const outputPath = resolve(
  process.argv[2]?.trim()
    || process.env.AE_ASSURANCE_REPORT?.trim()
    || `data/assurance/${report.suiteId}.json`,
);
await mkdir(dirname(outputPath), { recursive: true });
const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, {
  encoding: 'utf8',
  flag: 'wx',
  mode: 0o600,
});
await rename(temporaryPath, outputPath);
console.log(JSON.stringify({
  type: report.type,
  version: report.version,
  suiteId: report.suiteId,
  passed: report.passed,
  passedCaseCount: report.passedCaseCount,
  failedCaseCount: report.failedCaseCount,
  reportPath: outputPath,
}, null, 2));
if (!report.passed) process.exitCode = 1;
