#!/usr/bin/env node

import { join, resolve } from 'node:path';

import { buildHandoverEvidencePack, loadHandoverPlan } from '../src/handover/evidence-pack.js';

const planPath = resolve(process.env.AE_HANDOVER_PLAN_FILE?.trim() || join('config', 'handover-evidence.example.json'));
const outputRoot = process.env.AE_HANDOVER_OUTPUT_DIR?.trim() || join('data', 'handover');
const plan = await loadHandoverPlan(planPath);
const report = await buildHandoverEvidencePack({ plan, outputRoot });
console.log(JSON.stringify({
  type: report.type,
  version: report.version,
  packId: report.packId,
  entryCount: report.entryCount,
  totalBytes: report.totalBytes,
  artifactManifestSha256: report.artifactManifestSha256,
  outputDirectory: report.outputDirectory,
  externalActions: report.externalActions,
}, null, 2));
