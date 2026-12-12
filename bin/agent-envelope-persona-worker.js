#!/usr/bin/env node

import { createHostedRuntimeFromEnvironment } from '../src/runtime-config.js';
import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';
import { UnattendedPersonaRunner } from '../src/persona/runner.js';

function configuredMaxSteps() {
  const value = process.env.AE_PERSONA_MAX_STEPS?.trim();
  if (!value) return Number.POSITIVE_INFINITY;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('AE_PERSONA_MAX_STEPS must be a positive safe integer');
  return parsed;
}

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

if (process.env.AE_MANAGE_EMULATOR?.trim().toLowerCase() === 'true') {
  const emulator = await createEmulatorControllerFromEnvironment().start();
  process.stdout.write(`${JSON.stringify({
    type: 'agentenvelope.mobileEmulatorReady',
    serial: emulator.serial,
    avdName: emulator.avdName,
    bootMode: emulator.bootMode,
  })}\n`);
}
const runtime = await createHostedRuntimeFromEnvironment();
const runner = new UnattendedPersonaRunner({ runtime: runtime.persona });
try {
  const result = await runner.run({
    deviceId: runtime.device.deviceId,
    profile: runtime.personaProfile,
    seed: process.env.AE_PERSONA_SEED,
    startedAt: process.env.AE_PERSONA_STARTED_AT?.trim() || new Date().toISOString(),
    signal: controller.signal,
    maxSteps: configuredMaxSteps(),
    uiStateProvider: () => runtime.device.snapshot(),
    onStep: (step) => {
      process.stdout.write(`${JSON.stringify({
        type: 'agentenvelope.mobilePersonaStepResult',
        sequence: step.schedule.sequence,
        status: step.status,
        recordId: step.result.recordId,
        evidenceId: step.result.evidence?.evidenceId ?? null,
        passed: step.result.passed,
        completedAt: step.timing.completedAt,
      })}\n`);
    },
  });
  process.stdout.write(`${JSON.stringify({
    type: 'agentenvelope.mobilePersonaRunnerResult',
    status: result.status,
    executedSteps: result.executedSteps,
  })}\n`);
  if (result.status === 'recovery_required') process.exitCode = 2;
} finally {
  await runtime.observer.close?.();
}
