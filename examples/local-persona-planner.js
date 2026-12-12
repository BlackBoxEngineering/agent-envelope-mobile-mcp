import { join } from 'node:path';

import { createPersonaPlannerFromEnvironment } from '../src/persona/config.js';
import { loadPersonaProfile } from '../src/persona/profile.js';
import { SeededPersonaScheduler } from '../src/persona/scheduler.js';

const modelId = process.env.AE_LOCAL_AI_MODEL?.trim() || process.env.AE_AI_MODEL?.trim();
if (!modelId) throw new Error('AE_LOCAL_AI_MODEL or AE_AI_MODEL is required');
const profile = await loadPersonaProfile(
  process.env.AE_PERSONA_FILE?.trim() || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'),
);
const schedule = new SeededPersonaScheduler().planNext({
  profile,
  seed: process.env.AE_PERSONA_SEED?.trim() || 'local-planner-check',
  campaignId: 'local-planner-check',
  deviceId: 'local-device',
  sequence: 0,
  previousAt: new Date().toISOString(),
  allowedIntents: ['open_destination'],
});
const planner = createPersonaPlannerFromEnvironment({
  ...process.env,
  AE_AI_PROVIDER: 'local',
  AE_LOCAL_AI_MODEL: modelId,
});
const result = await planner.propose({
  profile,
  schedule,
  allowedActions: [{ intent: 'open_destination', resourceIds: ['home'], expectedState: 'browser_visible' }],
  uiState: { currentApp: 'launcher', currentPackage: 'com.android.launcher3', visibleLabels: ['Chrome'] },
  recentActions: [],
});
console.log(JSON.stringify({
  provider: result.provider,
  modelId: result.modelId,
  fallback: result.fallback,
  fallbackReason: result.fallbackReason ?? null,
  latencyMs: result.latencyMs ?? null,
  usage: result.usage ?? null,
  proposal: result.proposal,
}, null, 2));
