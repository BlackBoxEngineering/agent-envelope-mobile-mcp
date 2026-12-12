import { join } from 'node:path';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { createPersonaPlannerFromEnvironment } from '../src/persona/config.js';
import { loadPersonaProfile } from '../src/persona/profile.js';
import { PersonaRuntime } from '../src/persona/runtime.js';

const profile = await loadPersonaProfile(join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'));
const planner = createPersonaPlannerFromEnvironment({ ...process.env, AE_AI_PROVIDER: 'bedrock' });
const executionStore = new FileTransactionalExecutionStore({
  path: process.env.AE_EXECUTION_STATE_FILE?.trim() || join(process.cwd(), 'data', 'bedrock-persona-execution-state.json'),
});
const { gateway, governance } = createDemoRuntime({
  destinations: { home: 'https://example.test/' },
  actionIndexStore: executionStore,
  consumptionStore: executionStore,
});
const persona = new PersonaRuntime({ gateway, planner, destinationIds: ['home'], stateStore: executionStore });
const now = Date.now();
const step = await persona.runNextStep({
  deviceId: 'device-01',
  profile,
  seed: 'bedrock-persona-demo-seed',
  startedAt: new Date(now - 4 * 60 * 1000).toISOString(),
  now,
  uiState: {
    currentApp: 'launcher',
    currentPackage: 'com.android.launcher',
    currentActivity: 'Launcher',
    visibleLabels: ['Browser'],
    lastOutcome: 'campaign_started',
  },
});

console.log(JSON.stringify({
  status: step.status,
  schedule: step.schedule,
  planner: step.planner,
  governedResult: step.result ? {
    admitted: step.result.admitted,
    passed: step.result.passed,
    recordId: step.result.recordId,
    evidenceId: step.result.evidence.evidenceId,
  } : null,
  witness: governance.getWitnessStatus(),
}, null, 2));
