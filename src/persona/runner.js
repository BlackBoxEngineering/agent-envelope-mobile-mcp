function abortableDelay(milliseconds, signal) {
  if (signal?.aborted || milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export class UnattendedPersonaRunner {
  constructor({ runtime, clock = () => Date.now(), sleep = abortableDelay }) {
    if (!runtime || typeof runtime.runNextStep !== 'function') throw new Error('persona runtime is required');
    if (typeof clock !== 'function' || typeof sleep !== 'function') throw new Error('runner clock and sleep functions are required');
    this.runtime = runtime;
    this.clock = clock;
    this.sleep = sleep;
  }

  async run({
    deviceId,
    profile,
    seed,
    startedAt = new Date(this.clock()).toISOString(),
    signal,
    maxSteps = Number.POSITIVE_INFINITY,
    uiStateProvider = null,
    onStep = null,
    onSkipped = null,
  }) {
    if (!(maxSteps === Number.POSITIVE_INFINITY || (Number.isSafeInteger(maxSteps) && maxSteps > 0))) {
      throw new Error('maxSteps must be a positive safe integer or Infinity');
    }
    if (uiStateProvider !== null && typeof uiStateProvider !== 'function') throw new Error('uiStateProvider must be a function');
    if (onStep !== null && typeof onStep !== 'function') throw new Error('onStep must be a function');
    if (onSkipped !== null && typeof onSkipped !== 'function') throw new Error('onSkipped must be a function');

    let executedSteps = 0;
    let skippedSteps = 0;
    let lastStep = null;
    const recentActions = [];
    while (!signal?.aborted && executedSteps < maxSteps) {
      const now = this.clock();
      const step = await this.runtime.runNextStep({
        deviceId,
        profile,
        seed,
        startedAt,
        now,
        recentActions,
        uiStateProvider,
      });
      lastStep = step;

      if (step.status === 'scheduled') {
        const waitMs = Math.max(0, new Date(step.schedule.scheduledAt).getTime() - this.clock());
        await this.sleep(waitMs, signal);
        continue;
      }
      if (step.status === 'contended') {
        await this.sleep(50, signal);
        continue;
      }
      if (step.status === 'skipped') {
        skippedSteps += 1;
        if (onSkipped) await onSkipped(step);
        continue;
      }
      if (step.status === 'recovery_required') {
        return { status: 'recovery_required', executedSteps, skippedSteps, lastStep };
      }
      if (step.status !== 'executed') throw new Error(`unsupported persona step status: ${step.status}`);

      executedSteps += 1;
      recentActions.push(`${step.planner.proposal.intent}:${step.result.passed ? 'passed' : 'failed'}`);
      if (recentActions.length > 10) recentActions.shift();
      if (onStep) await onStep(step);
    }

    return {
      status: signal?.aborted ? 'stopped' : 'completed',
      executedSteps,
      skippedSteps,
      lastStep,
    };
  }
}
