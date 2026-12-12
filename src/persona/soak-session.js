import { randomUUID } from 'node:crypto';

const RECOVERY_STAGES = new Set(['ui_state', 'planner', 'dispatch', 'state_completion']);

function timingSummary(steps) {
  const delays = steps.map((step) => step.observedDelayFromScheduleMs).filter(Number.isFinite);
  if (!delays.length) return { sampleCount: 0, averageObservedDelayMs: null, maximumObservedDelayMs: null };
  return {
    sampleCount: delays.length,
    averageObservedDelayMs: Math.round(delays.reduce((sum, value) => sum + value, 0) / delays.length),
    maximumObservedDelayMs: Math.max(...delays),
  };
}

function progressSnapshot({ sessionId, deviceId, personaId, startedAt, status, requestedSteps, steps, skipped, updatedAt }) {
  return {
    type: 'agentenvelope.mobilePersonaSoakProgress',
    version: 1,
    sessionId,
    deviceId,
    personaId,
    startedAt,
    updatedAt,
    status,
    requestedSteps,
    executedSteps: steps.length,
    skippedSteps: skipped.length,
    passedSteps: steps.filter((step) => step.passed).length,
    failedSteps: steps.filter((step) => !step.passed).length,
    lastSequence: steps.at(-1)?.sequence ?? skipped.at(-1)?.sequence ?? null,
  };
}

export class PersonaSoakSession {
  constructor({ runner, clock = () => Date.now(), resourceMonitor = null }) {
    if (!runner || typeof runner.run !== 'function') throw new Error('unattended persona runner is required');
    if (typeof clock !== 'function') throw new Error('soak clock is required');
    if (resourceMonitor !== null
      && (typeof resourceMonitor.start !== 'function' || typeof resourceMonitor.stop !== 'function')) {
      throw new Error('resource monitor must provide start and stop');
    }
    this.runner = runner;
    this.clock = clock;
    this.resourceMonitor = resourceMonitor;
  }

  async run({ deviceId, profile, seed, startedAt, maxSteps, durationMs, uiStateProvider, signal, onStep = null, onProgress = null }) {
    if (!Number.isSafeInteger(durationMs) || durationMs < 1) throw new Error('durationMs must be a positive safe integer');
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('maxSteps must be a positive safe integer');
    if (onStep !== null && typeof onStep !== 'function') throw new Error('onStep must be a function');
    if (onProgress !== null && typeof onProgress !== 'function') throw new Error('onProgress must be a function');
    const sessionId = `ae-soak-${randomUUID()}`;
    const started = this.clock();
    const sessionStartedAt = new Date(started).toISOString();
    const controller = new AbortController();
    let durationElapsed = false;
    const stopFromCaller = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', stopFromCaller, { once: true });
    const timeout = setTimeout(() => {
      durationElapsed = true;
      controller.abort();
    }, durationMs);
    const steps = [];
    const skipped = [];
    const emitProgress = async (status) => {
      if (!onProgress) return;
      await onProgress(progressSnapshot({
        sessionId,
        deviceId,
        personaId: profile.personaId,
        startedAt: sessionStartedAt,
        status,
        requestedSteps: maxSteps,
        steps,
        skipped,
        updatedAt: new Date(this.clock()).toISOString(),
      }));
    };
    let resourceMonitorStarted = false;
    let resources = null;
    const stopResourceMonitor = async () => {
      if (!resourceMonitorStarted) return;
      resources = await this.resourceMonitor.stop();
      resourceMonitorStarted = false;
    };
    const buildReport = ({ status, executedSteps, skippedSteps, failureReason = null, recoveryStage = null }) => {
      const completed = this.clock();
      return {
        type: 'agentenvelope.mobilePersonaSoakReport',
        version: 1,
        sessionId,
        deviceId,
        personaId: profile.personaId,
        startedAt: sessionStartedAt,
        completedAt: new Date(completed).toISOString(),
        durationMs: completed - started,
        status,
        requestedSteps: maxSteps,
        executedSteps,
        skippedSteps,
        passedSteps: steps.filter((step) => step.passed).length,
        failedSteps: steps.filter((step) => !step.passed).length,
        timing: timingSummary(steps),
        resources,
        skipped,
        steps,
        ...(failureReason ? { failureReason } : {}),
        ...(RECOVERY_STAGES.has(recoveryStage) ? { recoveryStage } : {}),
      };
    };
    try {
      if (this.resourceMonitor) {
        await this.resourceMonitor.start();
        resourceMonitorStarted = true;
      }
      await emitProgress('active');
      const runnerResult = await this.runner.run({
        deviceId,
        profile,
        seed,
        startedAt,
        maxSteps,
        signal: controller.signal,
        uiStateProvider,
        onStep: async (step) => {
          const evidenceTiming = step.result.evidence?.timing ?? null;
          const record = {
            sequence: step.schedule.sequence,
            scheduledAt: step.schedule.scheduledAt,
            sampledDelayMs: step.schedule.sampledDelayMs,
            provider: step.planner.provider,
            modelId: step.planner.modelId,
            fallback: step.planner.fallback,
            passed: step.result.passed,
            recordId: step.result.recordId,
            evidenceId: step.result.evidence?.evidenceId ?? null,
            artifactBundleRef: step.result.evidence?.artifactBundle?.bundleRef ?? null,
            observedAt: evidenceTiming?.observedAt ?? null,
            observedDelayFromScheduleMs: evidenceTiming?.observedDelayFromScheduleMs ?? null,
            scheduleBound: evidenceTiming?.scheduleBound ?? null,
            dispatchWithinCapabilityWindow: evidenceTiming?.gatewayDispatchWithinCapabilityWindow ?? null,
          };
          steps.push(record);
          if (onStep) await onStep(record);
          await emitProgress('active');
        },
        onSkipped: async (step) => {
          skipped.push({
            sequence: step.schedule.sequence,
            scheduledAt: step.schedule.scheduledAt,
            sampledDelayMs: step.schedule.sampledDelayMs,
            reason: step.reason,
          });
          await emitProgress('active');
        },
      });
      await stopResourceMonitor();
      const report = buildReport({
        status: durationElapsed ? 'duration_elapsed' : runnerResult.status,
        executedSteps: runnerResult.executedSteps,
        skippedSteps: runnerResult.skippedSteps ?? skipped.length,
      });
      await emitProgress(report.status);
      return report;
    } catch (error) {
      await stopResourceMonitor();
      const recoveryRequired = error?.personaRecoveryRequired === true;
      const report = buildReport({
        status: recoveryRequired ? 'recovery_required' : 'failed',
        executedSteps: steps.length,
        skippedSteps: skipped.length,
        failureReason: recoveryRequired ? 'persona_recovery_required' : 'runner_error',
        recoveryStage: error?.personaRecoveryStage,
      });
      try {
        await emitProgress(report.status);
      } catch {
        // The terminal report remains the authoritative result when checkpoint persistence fails.
      }
      return report;
    } finally {
      if (resourceMonitorStarted) await this.resourceMonitor.stop();
      clearTimeout(timeout);
      signal?.removeEventListener('abort', stopFromCaller);
    }
  }
}
