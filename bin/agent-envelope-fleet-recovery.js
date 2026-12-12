#!/usr/bin/env node

import { join, resolve } from 'node:path';

import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';

function summarize(run) {
  const phases = { pending: 0, executing: 0, completed: 0 };
  const outcomes = { passed: 0, failed: 0, indeterminate: 0, skipped: 0 };
  const recoveryRequired = [];
  for (const scenario of run.scenarios) {
    phases[scenario.phase] += 1;
    if (scenario.outcome) outcomes[scenario.outcome.status] += 1;
    if (scenario.phase === 'executing') {
      recoveryRequired.push({
        scenarioId: scenario.scenarioId,
        deviceId: scenario.deviceId,
        claimedAt: scenario.claimedAt,
      });
    }
  }
  return {
    runId: run.runId,
    matrixId: run.matrixId,
    status: run.status,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    updatedAt: run.updatedAt,
    scenarioCount: run.scenarios.length,
    phases,
    outcomes,
    recoveryRequired,
  };
}

function usage() {
  return 'Usage: agent-envelope-fleet-recovery status [runId] | retry <runId> <scenarioId> | advance <runId> <scenarioId>';
}

const [command = 'status', runId, scenarioId, ...extra] = process.argv.slice(2);
if (extra.length || !['status', 'retry', 'advance'].includes(command)) throw new Error(usage());
const statePath = resolve(process.env.AE_FLEET_STATE_FILE?.trim() || join(process.cwd(), 'data', 'fleet', 'execution-state.json'));
const store = new FileTransactionalExecutionStore({ path: statePath });

if (command === 'status') {
  if (scenarioId) throw new Error(usage());
  if (runId) {
    const run = await store.getFleetRun(runId);
    if (!run) throw new Error(`fleet run was not found: ${runId}`);
    console.log(JSON.stringify({ statePath, run: summarize(run) }, null, 2));
  } else {
    const runs = await store.listFleetRuns();
    console.log(JSON.stringify({ statePath, runs: runs.map(summarize) }, null, 2));
  }
} else {
  if (!runId || !scenarioId) throw new Error(usage());
  const resolved = await store.resolveFleetScenario({
    runId,
    scenarioId,
    resolution: command,
    resolvedAt: new Date().toISOString(),
  });
  console.log(JSON.stringify({
    statePath,
    resolution: command,
    scenario: {
      scenarioId: resolved.scenarioId,
      deviceId: resolved.deviceId,
      phase: resolved.phase,
      outcome: resolved.outcome,
    },
  }, null, 2));
}
