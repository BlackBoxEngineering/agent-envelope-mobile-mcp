#!/usr/bin/env node

import { join, resolve } from 'node:path';

import { loadHandoverPlan, verifyHandoverEvidencePack } from '../src/handover/evidence-pack.js';

const planPath = resolve(process.env.AE_HANDOVER_PLAN_FILE?.trim() || join('config', 'handover-evidence.example.json'));
const outputRoot = resolve(process.env.AE_HANDOVER_OUTPUT_DIR?.trim() || join('data', 'handover'));
const plan = await loadHandoverPlan(planPath);
console.log(JSON.stringify(await verifyHandoverEvidencePack({ directory: resolve(outputRoot, plan.packId) }), null, 2));
