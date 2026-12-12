import assert from 'node:assert/strict';
import test from 'node:test';

import { GovernedBrowserScenarioWorker } from '../src/fleet/browser-scenario-worker.js';

function executableScenario(overrides = {}) {
  return {
    scenarioId: 'ae-scenario-test',
    supportStatus: 'executable',
    selection: {
      build: 'candidate-build',
      deviceProfile: 'android-api-35-medium',
      persona: 'routine-commuter-v1',
      destination: 'home',
      network: 'wifi-nominal',
      vpnExit: 'direct',
      gnss: 'lab-origin',
      environment: 'baseline',
      ...overrides,
    },
  };
}

function toolResult(operation, index, { passed = true, evidence = true, classification = null } = {}) {
  return {
    operation,
    recordId: `record-${index}`,
    passed,
    evidence: evidence ? {
      evidenceId: `evidence-${index}`,
      artifactBundle: { bundleRef: `campaign-test/device-01/record-${index}/evidence-${index}` },
    } : null,
    finding: passed ? null : { findingId: `finding-${index}`, classification },
  };
}

test('browser scenario worker applies governed network and VPN conditions before the browser action', async () => {
  const calls = [];
  const gateway = {
    campaignId: 'campaign-test',
    assignDevice(input) { calls.push(['assignment', input]); },
    pauseDevice() { calls.push(['pause']); },
    resumeDevice() { calls.push(['resume']); },
    revokeDevice() { calls.push(['revoke']); },
    async connectNetwork(input) { calls.push(['network', input]); return toolResult('phone.connect_network', 1); },
    async setVpn(input) { calls.push(['vpn', input]); return toolResult('phone.set_vpn', 2); },
    async openDestination(input) { calls.push(['browser', input]); return toolResult('phone.open_destination', 3); },
  };
  const worker = new GovernedBrowserScenarioWorker({ gateway });
  const result = await worker.executeScenario({
    deviceId: 'device-01',
    scenario: executableScenario(),
    signal: new AbortController().signal,
  });

  assert.deepEqual(calls, [
    ['assignment', { deviceId: 'device-01', personaId: 'routine-commuter-v1', personaSeed: 'fleet:ae-scenario-test' }],
    ['network', { deviceId: 'device-01', networkId: 'wifi-nominal' }],
    ['vpn', { deviceId: 'device-01', exitNodeId: 'direct' }],
    ['browser', { deviceId: 'device-01', destinationId: 'home' }],
  ]);
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.actionRefs.map((reference) => reference.operation), [
    'phone.connect_network',
    'phone.set_vpn',
    'phone.open_destination',
  ]);
  assert.equal(result.actionRefs[2].artifactBundleRef, 'campaign-test/device-01/record-3/evidence-3');
});

test('browser scenario worker stops after an independently observed condition failure', async () => {
  const calls = [];
  const gateway = {
    campaignId: 'campaign-test',
    assignDevice() {},
    pauseDevice() {},
    resumeDevice() {},
    revokeDevice() {},
    async connectNetwork() { calls.push('network'); return toolResult('phone.connect_network', 1, { passed: false, classification: 'network_state_mismatch' }); },
    async setVpn() { calls.push('vpn'); return toolResult('phone.set_vpn', 2); },
    async openDestination() { calls.push('browser'); return toolResult('phone.open_destination', 3); },
  };
  const result = await new GovernedBrowserScenarioWorker({ gateway }).executeScenario({
    deviceId: 'device-01',
    scenario: executableScenario(),
  });

  assert.equal(result.status, 'failed');
  assert.deepEqual(calls, ['network']);
  assert.equal(result.actionRefs[0].findingId, 'finding-1');
});

test('browser scenario worker treats missing independent evidence as indeterminate', async () => {
  const gateway = {
    campaignId: 'campaign-test',
    assignDevice() {},
    pauseDevice() {},
    resumeDevice() {},
    revokeDevice() {},
    async connectNetwork() { return toolResult('phone.connect_network', 1, { passed: false, evidence: false, classification: 'observation_unavailable' }); },
    async setVpn() { throw new Error('must not run'); },
    async openDestination() { throw new Error('must not run'); },
  };
  const result = await new GovernedBrowserScenarioWorker({ gateway }).executeScenario({
    deviceId: 'device-01',
    scenario: executableScenario(),
  });
  assert.equal(result.status, 'indeterminate');
});

test('browser scenario worker refuses unsupported conditions before using the gateway', async () => {
  let calls = 0;
  const gateway = {
    campaignId: 'campaign-test',
    assignDevice() {},
    pauseDevice() {},
    resumeDevice() {},
    revokeDevice() {},
    async connectNetwork() { calls += 1; },
    async setVpn() { calls += 1; },
    async openDestination() { calls += 1; },
  };
  const worker = new GovernedBrowserScenarioWorker({ gateway });
  await assert.rejects(
    worker.executeScenario({ deviceId: 'device-01', scenario: executableScenario({ environment: 'interruption-heavy' }) }),
    (error) => error.code === 'unsupported_scenario_condition',
  );
  assert.equal(calls, 0);
});

test('browser scenario worker checks cancellation between governed actions', async () => {
  const controller = new AbortController();
  let vpnCalls = 0;
  const gateway = {
    campaignId: 'campaign-test',
    assignDevice() {},
    pauseDevice() {},
    resumeDevice() {},
    revokeDevice() {},
    async connectNetwork() { controller.abort(); return toolResult('phone.connect_network', 1); },
    async setVpn() { vpnCalls += 1; return toolResult('phone.set_vpn', 2); },
    async openDestination() { throw new Error('must not run'); },
  };
  const worker = new GovernedBrowserScenarioWorker({ gateway });
  await assert.rejects(
    worker.executeScenario({ deviceId: 'device-01', scenario: executableScenario(), signal: controller.signal }),
    (error) => error.code === 'scenario_aborted',
  );
  assert.equal(vpnCalls, 0);
});

test('browser scenario worker waits for a seeded persona schedule and binds it to the browser action', async () => {
  let now = Date.parse('2026-09-26T10:00:00.000Z');
  let browserInput = null;
  const gateway = {
    campaignId: 'campaign-test',
    assignDevice() {},
    pauseDevice() {},
    resumeDevice() {},
    revokeDevice() {},
    async connectNetwork() { return toolResult('phone.connect_network', 1); },
    async setVpn() { return toolResult('phone.set_vpn', 2); },
    async openDestination(input) { browserInput = input; return toolResult('phone.open_destination', 3); },
  };
  const scheduler = {
    planNext(input) {
      assert.equal(input.profile.personaId, 'routine-commuter-v1');
      assert.equal(input.seed, 'fleet:ae-scenario-test');
      return { sequence: 0, scheduledAt: new Date(now + 75_000).toISOString(), sampledDelayMs: 75_000 };
    },
  };
  const worker = new GovernedBrowserScenarioWorker({
    gateway,
    personaProfiles: {
      'routine-commuter-v1': { personaId: 'routine-commuter-v1', timing: { maxStartLatenessMs: 300_000 } },
    },
    scheduler,
    clock: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
  });
  const result = await worker.executeScenario({ deviceId: 'device-01', scenario: executableScenario() });

  assert.equal(result.status, 'passed');
  assert.deepEqual(browserInput.personaSchedule, {
    sequence: 0,
    scenarioId: 'ae-scenario-test',
    scheduledAt: '2026-09-26T10:01:15.000Z',
    sampledDelayMs: 75_000,
    maxStartLatenessMs: 300_000,
  });
});

test('browser scenario worker uses one shared planner after governed state capture', async () => {
  let now = Date.parse('2026-09-26T10:00:00.000Z');
  const calls = [];
  const profile = { personaId: 'routine-commuter-v1', timing: { maxStartLatenessMs: 300_000 } };
  const gateway = {
    campaignId: 'campaign-test',
    assignDevice() {},
    pauseDevice() {},
    resumeDevice() {},
    revokeDevice() {},
    async connectNetwork() { return toolResult('phone.connect_network', 1); },
    async setVpn() { return toolResult('phone.set_vpn', 2); },
    async captureState(input) {
      calls.push(['capture', input]);
      return { ...toolResult('phone.capture_state', 3), state: { currentApp: 'launcher', processState: 'running' } };
    },
    async openDestination(input) {
      calls.push(['browser', input]);
      return toolResult('phone.open_destination', 4);
    },
  };
  const planner = {
    async propose(input) {
      calls.push(['planner', input]);
      return {
        proposal: { intent: 'open_destination', resourceId: 'home', expectedState: 'browser_visible', reasonCode: 'routine_match', confidence: 1 },
        provider: 'local',
        modelId: 'qwen3:4b-instruct',
        fallback: false,
        latencyMs: 42,
      };
    },
  };
  const scheduler = {
    planNext() {
      return { sequence: 0, scheduledAt: new Date(now + 1_000).toISOString(), sampledDelayMs: 1_000, preferredIntent: 'open_destination', interrupted: false };
    },
  };
  const worker = new GovernedBrowserScenarioWorker({
    gateway,
    planner,
    personaProfiles: { 'routine-commuter-v1': profile },
    scheduler,
    clock: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
  });
  const result = await worker.executeScenario({ deviceId: 'device-01', scenario: executableScenario() });

  assert.equal(result.status, 'passed');
  assert.deepEqual(result.actionRefs.map((reference) => reference.operation), [
    'phone.connect_network',
    'phone.set_vpn',
    'phone.capture_state',
    'phone.open_destination',
  ]);
  assert.deepEqual(result.planner, {
    provider: 'local',
    modelId: 'qwen3:4b-instruct',
    fallback: false,
    fallbackReason: null,
    latencyMs: 42,
  });
  assert.equal(calls[0][0], 'capture');
  assert.equal(calls[1][0], 'planner');
  assert.equal(calls[1][1].profile, profile);
  assert.deepEqual(calls[1][1].allowedActions, [{
    intent: 'open_destination',
    resourceIds: ['home'],
    expectedState: 'browser_visible',
  }]);
  assert.deepEqual(calls[1][1].uiState, { currentApp: 'launcher', processState: 'running' });
  assert.equal(calls[2][0], 'browser');
});
