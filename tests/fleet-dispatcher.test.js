import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { contentHash } from 'agent-envelope-sdk';

import { FileTransactionalExecutionStore } from '../src/execution/transactional-store.js';
import { FleetDispatcher } from '../src/fleet/dispatcher.js';
import { MobileMcpGateway } from '../src/gateway.js';

function scenario(id) {
  return {
    type: 'agentenvelope.mobileCoverageScenario',
    version: 1,
    scenarioId: id,
    supportStatus: 'executable',
    selection: { persona: 'routine-commuter-v1' },
  };
}

function assignments(entries) {
  const assignedScenarioCount = entries.reduce((count, entry) => count + entry.scenarios.length, 0);
  return {
    type: 'agentenvelope.mobileCoverageAssignments',
    version: 1,
    matrixId: 'ae-matrix-test',
    deviceCount: entries.length,
    assignedScenarioCount,
    withheldPlannedCount: 0,
    assignments: entries,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('fleet dispatcher runs devices concurrently and keeps each device queue serial', async () => {
  const firstStarted = deferred();
  const secondStarted = deferred();
  const release = deferred();
  const activeByDevice = new Map();
  const maximumByDevice = new Map();
  let activeFleet = 0;
  let maximumFleet = 0;
  const order = [];
  const makeWorker = (started) => ({
    async executeScenario({ deviceId, scenario: item }) {
      const deviceActive = (activeByDevice.get(deviceId) ?? 0) + 1;
      activeByDevice.set(deviceId, deviceActive);
      maximumByDevice.set(deviceId, Math.max(maximumByDevice.get(deviceId) ?? 0, deviceActive));
      activeFleet += 1;
      maximumFleet = Math.max(maximumFleet, activeFleet);
      order.push(`start:${item.scenarioId}`);
      started.resolve();
      await release.promise;
      order.push(`end:${item.scenarioId}`);
      activeFleet -= 1;
      activeByDevice.set(deviceId, deviceActive - 1);
      return {
        status: 'passed',
        planner: {
          provider: 'local',
          modelId: 'qwen3:4b-instruct',
          fallback: false,
          fallbackReason: null,
          latencyMs: 42,
        },
        actionRefs: [{ operation: 'phone.open_destination', recordId: `record-${item.scenarioId}` }],
      };
    },
  });
  const dispatcher = new FleetDispatcher({
    workers: {
      'device-01': makeWorker(firstStarted),
      'device-02': makeWorker(secondStarted),
    },
  });
  const run = dispatcher.run({
    assignments: assignments([
      { deviceId: 'device-01', scenarios: [scenario('scenario-01'), scenario('scenario-03')] },
      { deviceId: 'device-02', scenarios: [scenario('scenario-02')] },
    ]),
  });

  await Promise.all([firstStarted.promise, secondStarted.promise]);
  assert.equal(dispatcher.getStatus().devices.filter((device) => device.activeScenarioId).length, 2);
  release.resolve();
  const report = await run;

  assert.equal(maximumFleet, 2);
  assert.deepEqual([...maximumByDevice.values()], [1, 1]);
  assert.ok(order.indexOf('end:scenario-01') < order.indexOf('start:scenario-03'));
  assert.equal(report.status, 'completed');
  assert.deepEqual(report.outcomes[0].planner, {
    provider: 'local',
    modelId: 'qwen3:4b-instruct',
    fallback: false,
    fallbackReason: null,
    latencyMs: 42,
  });
  assert.deepEqual(report.outcomeCounts, { passed: 3, failed: 0, indeterminate: 0, skipped: 0 });
  assert.deepEqual(report.outcomes.map((outcome) => outcome.scenarioId), ['scenario-01', 'scenario-03', 'scenario-02']);
});

test('campaign pause blocks dispatch and resume releases every device queue', async () => {
  const calls = [];
  const controls = [];
  const worker = (deviceId) => ({
    pause() { controls.push(`pause:${deviceId}`); },
    resume() { controls.push(`resume:${deviceId}`); },
    async executeScenario({ scenario: item }) {
      calls.push(item.scenarioId);
      return { status: 'passed' };
    },
  });
  const dispatcher = new FleetDispatcher({
    workers: { 'device-01': worker('device-01'), 'device-02': worker('device-02') },
  });
  dispatcher.pauseCampaign();
  const run = dispatcher.run({
    assignments: assignments([
      { deviceId: 'device-01', scenarios: [scenario('scenario-01')] },
      { deviceId: 'device-02', scenarios: [scenario('scenario-02')] },
    ]),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
  dispatcher.resumeCampaign();
  const report = await run;

  assert.deepEqual(calls.sort(), ['scenario-01', 'scenario-02']);
  assert.deepEqual(controls, ['pause:device-01', 'pause:device-02', 'resume:device-01', 'resume:device-02']);
  assert.equal(report.status, 'completed');
});

test('operator takeover pauses only the selected device until it is resumed', async () => {
  const calls = [];
  const dispatcher = new FleetDispatcher({
    workers: {
      'device-01': { async executeScenario({ scenario: item }) { calls.push(item.scenarioId); return { status: 'passed' }; } },
      'device-02': { async executeScenario({ scenario: item }) { calls.push(item.scenarioId); return { status: 'passed' }; } },
    },
  });
  dispatcher.takeOverDevice('device-01');
  const run = dispatcher.run({
    assignments: assignments([
      { deviceId: 'device-01', scenarios: [scenario('scenario-01')] },
      { deviceId: 'device-02', scenarios: [scenario('scenario-02')] },
    ]),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['scenario-02']);
  assert.deepEqual(dispatcher.getStatus().devices.find((device) => device.deviceId === 'device-01'), {
    deviceId: 'device-01',
    status: 'paused',
    reason: 'operator_takeover',
    activeScenarioId: null,
  });
  dispatcher.resumeDevice('device-01');
  const report = await run;
  assert.deepEqual(calls, ['scenario-02', 'scenario-01']);
  assert.equal(report.outcomeCounts.passed, 2);
});

test('campaign revocation aborts active work and skips work that has not started', async () => {
  const started = deferred();
  let revoked = 0;
  const dispatcher = new FleetDispatcher({
    workers: {
      'device-01': {
        revoke() { revoked += 1; },
        executeScenario({ signal }) {
          started.resolve();
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
          });
        },
      },
    },
  });
  const run = dispatcher.run({
    assignments: assignments([{
      deviceId: 'device-01',
      scenarios: [scenario('scenario-01'), scenario('scenario-02')],
    }]),
  });
  await started.promise;
  dispatcher.revokeCampaign();
  const report = await run;

  assert.equal(revoked, 1);
  assert.equal(report.status, 'revoked');
  assert.deepEqual(report.outcomes.map(({ status, reason }) => ({ status, reason })), [
    { status: 'indeterminate', reason: 'campaign_revoked' },
    { status: 'skipped', reason: 'campaign_revoked' },
  ]);
});

test('dispatcher refuses duplicate and planned scenarios before invoking a worker', async () => {
  let calls = 0;
  const dispatcher = new FleetDispatcher({
    workers: { 'device-01': { async executeScenario() { calls += 1; return { status: 'passed' }; } } },
  });
  const planned = scenario('scenario-planned');
  planned.supportStatus = 'planned';
  await assert.rejects(
    dispatcher.run({ assignments: assignments([{ deviceId: 'device-01', scenarios: [planned] }]) }),
    /refuses a non-executable scenario/,
  );
  await assert.rejects(
    dispatcher.run({
      assignments: assignments([{
        deviceId: 'device-01',
        scenarios: [scenario('scenario-duplicate'), scenario('scenario-duplicate')],
      }]),
    }),
    /duplicate scenario id/,
  );
  assert.equal(calls, 0);
});

test('worker failures become bounded indeterminate outcomes without exposing exception text', async () => {
  const dispatcher = new FleetDispatcher({
    workers: {
      'device-01': {
        async executeScenario() {
          throw Object.assign(new Error('secret device detail'), { code: 'adb_timeout' });
        },
      },
    },
  });
  const report = await dispatcher.run({
    assignments: assignments([{ deviceId: 'device-01', scenarios: [scenario('scenario-01')] }]),
  });

  assert.equal(report.outcomes[0].status, 'indeterminate');
  assert.equal(report.outcomes[0].reason, 'adb_timeout');
  assert.equal(JSON.stringify(report).includes('secret device detail'), false);
});

test('dispatcher rejects unsafe evidence bundle references from workers', async () => {
  const dispatcher = new FleetDispatcher({
    workers: {
      'device-01': {
        async executeScenario() {
          return {
            status: 'passed',
            actionRefs: [{
              operation: 'phone.open_destination',
              recordId: 'record-01',
              artifactBundleRef: '../../../../private',
            }],
          };
        },
      },
    },
  });
  const report = await dispatcher.run({
    assignments: assignments([{ deviceId: 'device-01', scenarios: [scenario('scenario-01')] }]),
  });

  assert.equal(report.outcomes[0].status, 'indeterminate');
  assert.equal(report.outcomes[0].reason, 'invalid_worker_result');
  assert.deepEqual(report.outcomes[0].actionRefs, []);
});

test('gateway device controls isolate takeover and revocation to the selected device', () => {
  const gateway = new MobileMcpGateway({ campaignId: 'campaign-test', destinations: { home: 'https://example.test/' } });
  for (const deviceId of ['device-01', 'device-02']) {
    gateway.registerDevice({
      device: { deviceId },
      executor: {},
      authority: {},
      observer: {},
    });
  }

  gateway.pauseDevice('device-01');
  assert.equal(gateway.isDeviceActive('device-01'), false);
  assert.equal(gateway.isDeviceActive('device-02'), true);
  gateway.resumeDevice('device-01');
  assert.equal(gateway.isDeviceActive('device-01'), true);
  gateway.revokeDevice('device-01');
  assert.equal(gateway.isDeviceActive('device-01'), false);
  assert.throws(() => gateway.resumeDevice('device-01'), (error) => error.code === 'device_revoked');
  assert.equal(gateway.isDeviceActive('device-02'), true);
});

test('durable fleet recovery blocks interrupted work until an operator retries it', async () => {
  const directory = resolve(await mkdtemp(join(tmpdir(), 'ae-mobile-fleet-')));
  try {
    const store = new FileTransactionalExecutionStore({ path: join(directory, 'execution-state.json') });
    const planned = assignments([{
      deviceId: 'device-01',
      scenarios: [scenario('scenario-01'), scenario('scenario-02')],
    }]);
    const queueShape = planned.assignments.map(({ deviceId, scenarios }) => ({ deviceId, scenarios }));
    await store.loadFleetRun({
      runId: 'fleet-run-recovery',
      matrixId: planned.matrixId,
      assignmentsHash: contentHash({ matrixId: planned.matrixId, queues: queueShape }),
      scenarios: [
        { scenarioId: 'scenario-01', deviceId: 'device-01', ordinal: 0 },
        { scenarioId: 'scenario-02', deviceId: 'device-01', ordinal: 1 },
      ],
      startedAt: '2026-09-26T10:00:00.000Z',
    });
    await store.claimFleetScenario({
      runId: 'fleet-run-recovery',
      scenarioId: 'scenario-01',
      claimedAt: '2026-09-26T10:01:00.000Z',
    });
    await store.completeFleetScenario({
      runId: 'fleet-run-recovery',
      outcome: {
        scenarioId: 'scenario-01',
        deviceId: 'device-01',
        status: 'passed',
        reason: null,
        startedAt: '2026-09-26T10:01:00.000Z',
        completedAt: '2026-09-26T10:02:00.000Z',
        actionRefs: [{ operation: 'phone.open_destination', recordId: 'record-01' }],
      },
    });
    await store.claimFleetScenario({
      runId: 'fleet-run-recovery',
      scenarioId: 'scenario-02',
      claimedAt: '2026-09-26T10:03:00.000Z',
    });

    const calls = [];
    let now = new Date('2026-09-26T11:00:00.000Z').getTime();
    const dispatcher = new FleetDispatcher({
      workers: {
        'device-01': {
          async executeScenario({ scenario: item }) {
            calls.push(item.scenarioId);
            return { status: 'passed', actionRefs: [{ operation: 'phone.open_destination', recordId: 'record-02' }] };
          },
        },
      },
      runStore: store,
      clock: () => { now += 1_000; return now; },
    });

    const blocked = await dispatcher.run({ assignments: planned, runId: 'fleet-run-recovery' });
    assert.equal(blocked.status, 'recovery_required');
    assert.deepEqual(blocked.recoveryRequired.map(({ scenarioId }) => scenarioId), ['scenario-02']);
    assert.deepEqual(blocked.outcomes.map(({ scenarioId }) => scenarioId), ['scenario-01']);
    assert.deepEqual(calls, []);

    await dispatcher.resolveRecovery({ runId: 'fleet-run-recovery', scenarioId: 'scenario-02', resolution: 'retry' });
    const resumed = await dispatcher.run({ assignments: planned, runId: 'fleet-run-recovery' });
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(resumed.outcomes.map(({ scenarioId }) => scenarioId), ['scenario-01', 'scenario-02']);
    assert.deepEqual(calls, ['scenario-02']);

    const repeated = await dispatcher.run({ assignments: planned, runId: 'fleet-run-recovery' });
    assert.equal(repeated.status, 'completed');
    assert.deepEqual(calls, ['scenario-02']);

    const changed = structuredClone(planned);
    changed.assignments[0].scenarios[0].selection.persona = 'field-worker-v1';
    await assert.rejects(
      dispatcher.run({ assignments: changed, runId: 'fleet-run-recovery' }),
      /assignments do not match durable state/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('operator can advance an interrupted durable scenario as indeterminate', async () => {
  const directory = resolve(await mkdtemp(join(tmpdir(), 'ae-mobile-fleet-')));
  try {
    const store = new FileTransactionalExecutionStore({ path: join(directory, 'execution-state.json') });
    const planned = assignments([{ deviceId: 'device-01', scenarios: [scenario('scenario-01')] }]);
    await store.loadFleetRun({
      runId: 'fleet-run-advance',
      matrixId: planned.matrixId,
      assignmentsHash: contentHash({ matrixId: planned.matrixId, queues: planned.assignments }),
      scenarios: [{ scenarioId: 'scenario-01', deviceId: 'device-01', ordinal: 0 }],
      startedAt: '2026-09-26T10:00:00.000Z',
    });
    await store.claimFleetScenario({
      runId: 'fleet-run-advance',
      scenarioId: 'scenario-01',
      claimedAt: '2026-09-26T10:01:00.000Z',
    });
    const dispatcher = new FleetDispatcher({
      workers: { 'device-01': { async executeScenario() { throw new Error('must not run'); } } },
      runStore: store,
      clock: () => new Date('2026-09-26T10:05:00.000Z').getTime(),
    });
    await dispatcher.resolveRecovery({ runId: 'fleet-run-advance', scenarioId: 'scenario-01', resolution: 'advance' });
    const report = await dispatcher.run({ assignments: planned, runId: 'fleet-run-advance' });
    assert.equal(report.status, 'completed');
    assert.deepEqual(report.outcomeCounts, { passed: 0, failed: 0, indeterminate: 1, skipped: 0 });
    assert.equal(report.outcomes[0].reason, 'operator_advanced_after_interruption');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
