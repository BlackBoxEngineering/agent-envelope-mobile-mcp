import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { contentHash, verifyAction } from 'agent-envelope-sdk';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { SimulatedAndroidDevice } from '../src/device/simulated-android.js';
import { ExecutionDeniedError } from '../src/errors.js';
import { FileEvidenceStore } from '../src/evidence/file-store.js';
import { loadReplayBundle } from '../src/evidence/replay-bundle.js';
import { createMobileMcpServer } from '../src/mcp-server.js';

test('an admitted browser action executes, is observed, and advances the witness chain', async () => {
  const { gateway, governance } = createDemoRuntime();

  const result = await gateway.openDestination({ deviceId: 'device-01', destinationId: 'home' });

  assert.equal(result.admitted, true);
  assert.equal(result.passed, true);
  assert.equal(result.finding, null);
  assert.equal(governance.getWitnessStatus().height, 1);
  const { signature, ...observation } = result.evidence;
  assert.equal(verifyAction({
    message: observation,
    signature,
    expectedAddress: observation.observerAddress,
  }).valid, true);
  assert.equal(JSON.stringify(result).includes('actionSeedHex'), false);
});

test('a system ANR dialog produces an independently signed application-not-responding finding', async () => {
  class BrowserAnrDevice extends SimulatedAndroidDevice {
    async execute(operation, args) {
      const result = await super.execute(operation, args);
      if (operation === 'phone.open_destination') {
        this.state.processState = 'unresponsive';
        this.state.anrObserved = true;
      }
      return result;
    }
  }
  const { gateway } = createDemoRuntime({ device: new BrowserAnrDevice({ deviceId: 'device-01' }) });

  const result = await gateway.openDestination({ deviceId: 'device-01', destinationId: 'home' });

  assert.equal(result.passed, false);
  assert.equal(result.finding.classification, 'application_not_responding');
  assert.equal(result.evidence.observed.anrObserved, true);
  assert.match(result.finding.summary, /application-not-responding/);
});

test('an unapproved destination is denied before action admission', async () => {
  const { gateway, governance, device } = createDemoRuntime();

  await assert.rejects(
    gateway.openDestination({ deviceId: 'device-01', destinationId: 'unknown' }),
    (error) => error.code === 'destination_not_allowed',
  );
  assert.equal(governance.activity.length, 0);
  assert.equal((await device.snapshot()).currentUrl, null);
});

test('a governed state capture retains independently signed diagnostic evidence', async (t) => {
  const rootDirectory = await mkdtemp(join(tmpdir(), 'ae-mobile-capture-'));
  t.after(() => rm(rootDirectory, { recursive: true, force: true }));
  const { gateway, governance } = createDemoRuntime({
    evidenceStore: new FileEvidenceStore({ rootDirectory }),
  });

  const result = await gateway.captureState({
    deviceId: 'device-01',
    observationProfileId: 'ui-state-v1',
  });

  assert.equal(result.admitted, true);
  assert.equal(result.passed, true);
  assert.deepEqual(result.state, {
    processState: 'running',
    currentApp: 'launcher',
    observationComplete: true,
  });
  assert.equal(result.evidence.expected.observationProfileId, 'ui-state-v1');
  assert.equal(result.evidence.artifactBundle.artifactCount, 3);
  assert.equal(JSON.stringify(result.evidence).includes('<hierarchy'), false);
  assert.equal(governance.getWitnessStatus().height, 1);
  const { signature, ...observation } = result.evidence;
  assert.equal(verifyAction({
    message: observation,
    signature,
    expectedAddress: observation.observerAddress,
  }).valid, true);
});

test('an unapproved state-capture profile is denied before action admission', async () => {
  const { gateway, governance } = createDemoRuntime();

  await assert.rejects(
    gateway.captureState({ deviceId: 'device-01', observationProfileId: 'raw-device-dump' }),
    (error) => error.code === 'observation_profile_not_allowed',
  );
  assert.equal(governance.activity.length, 0);
});

test('an approved map route is capability-bound and independently checked against GNSS', async () => {
  const device = new SimulatedAndroidDevice({
    deviceId: 'device-01',
    location: { latitudeE6: 52034400, longitudeE6: -774700 },
  });
  const { gateway, governance } = createDemoRuntime({ device });

  const result = await gateway.useMapRoute({
    deviceId: 'device-01',
    routeId: 'mk-central-to-bletchley-park',
  });

  assert.equal(result.admitted, true);
  assert.equal(result.passed, true);
  assert.deepEqual(result.state, {
    currentApp: 'maps',
    routeIntentObserved: true,
    gnssWithinStartRadius: true,
    startDistanceMeters: 0,
  });
  assert.equal(result.evidence.expected.routeId, 'mk-central-to-bletchley-park');
  assert.equal(result.replay.input.routeId, 'mk-central-to-bletchley-park');
  assert.equal(governance.getWitnessStatus().height, 1);
  const { signature, ...observation } = result.evidence;
  assert.equal(verifyAction({
    message: observation,
    signature,
    expectedAddress: observation.observerAddress,
  }).valid, true);
});

test('an unapproved map route is denied before action admission', async () => {
  const { gateway, governance } = createDemoRuntime();

  await assert.rejects(
    gateway.useMapRoute({ deviceId: 'device-01', routeId: 'unapproved-route' }),
    (error) => error.code === 'route_not_allowed',
  );
  assert.equal(governance.activity.length, 0);
});

test('a map route outside its assigned GNSS start area produces a signed drift finding', async () => {
  const device = new SimulatedAndroidDevice({
    deviceId: 'device-01',
    location: { latitudeE6: 51507400, longitudeE6: -127800 },
  });
  const { gateway } = createDemoRuntime({ device });

  const result = await gateway.useMapRoute({
    deviceId: 'device-01',
    routeId: 'mk-central-to-bletchley-park',
  });

  assert.equal(result.passed, false);
  assert.equal(result.finding.classification, 'gnss_drift');
  assert.equal(result.state.gnssWithinStartRadius, false);
  assert.ok(result.state.startDistanceMeters > 50_000);
});

test('an approved network profile is capability-bound and independently observed', async () => {
  const { gateway, governance } = createDemoRuntime();
  const result = await gateway.connectNetwork({ deviceId: 'device-01', networkId: 'wifi-nominal' });

  assert.equal(result.admitted, true);
  assert.equal(result.passed, true);
  assert.equal(result.state.ssid, 'AndroidWifi');
  assert.equal(result.state.reachable, true);
  assert.equal(result.replay.input.networkId, 'wifi-nominal');
  assert.equal(governance.getWitnessStatus().height, 1);
});

test('an unapproved network is denied before action admission', async () => {
  const { gateway, governance } = createDemoRuntime();
  await assert.rejects(
    gateway.connectNetwork({ deviceId: 'device-01', networkId: 'unapproved-network' }),
    (error) => error.code === 'network_not_allowed',
  );
  assert.equal(governance.activity.length, 0);
});

test('a direct exit is independently verified without claiming a VPN tunnel', async () => {
  const { gateway, governance } = createDemoRuntime();
  const result = await gateway.setVpn({ deviceId: 'device-01', exitNodeId: 'direct' });

  assert.equal(result.admitted, true);
  assert.equal(result.passed, true);
  assert.deepEqual(result.state, {
    exitNodeId: 'direct', vpnActive: false, activeVpnPackage: null, direct: true,
  });
  assert.equal(governance.getWitnessStatus().height, 1);
});

test('a mismatched VPN package produces a signed VPN state finding', async () => {
  class MismatchedVpnDevice extends SimulatedAndroidDevice {
    snapshotVpn(profile) {
      return {
        ...super.snapshotVpn(profile),
        vpnActive: true,
        activeVpnPackage: 'unapproved.example.vpn',
        direct: false,
      };
    }
  }
  const { gateway } = createDemoRuntime({
    device: new MismatchedVpnDevice({ deviceId: 'device-01' }),
    vpnExits: {
      'lab-exit-a': {
        mode: 'android-app',
        packageName: 'engineering.blackbox.agentenvelope.vpn',
        connectAction: 'engineering.blackbox.agentenvelope.vpn.CONNECT_LAB_EXIT_A',
      },
    },
  });
  const result = await gateway.setVpn({ deviceId: 'device-01', exitNodeId: 'lab-exit-a' });
  assert.equal(result.passed, false);
  assert.equal(result.finding.classification, 'vpn_state_mismatch');
  assert.equal(result.state.vpnActive, true);
  assert.equal(result.state.activeVpnPackage, 'unapproved.example.vpn');
});

test('an unapproved VPN exit is denied before action admission', async () => {
  const { gateway, governance } = createDemoRuntime();
  await assert.rejects(
    gateway.setVpn({ deviceId: 'device-01', exitNodeId: 'unknown-exit' }),
    (error) => error.code === 'vpn_exit_not_allowed',
  );
  assert.equal(governance.activity.length, 0);
});

test('an approved SMS uses opaque contact and template ids and returns verifier-safe state', async () => {
  const { gateway, governance } = createDemoRuntime();
  const result = await gateway.sendSms({
    deviceId: 'device-01',
    contactId: 'emulator-self',
    templateId: 'routine-check-in',
  });

  assert.equal(result.admitted, true);
  assert.equal(result.passed, true);
  assert.equal(result.state.deliveryState, 'submitted');
  assert.equal(result.state.bubbleObserved, true);
  assert.equal(result.state.providerRecordObserved, true);
  assert.deepEqual(result.replay.input, {
    deviceId: 'device-01', contactId: 'emulator-self', templateId: 'routine-check-in',
  });
  assert.equal(JSON.stringify(result).includes('5554'), false);
  assert.equal(JSON.stringify(result).includes('AgentEnvelope emulator SMS check.'), false);
  assert.equal(governance.getWitnessStatus().height, 1);
});

test('unapproved SMS contacts and templates are denied before admission', async () => {
  const { gateway, governance } = createDemoRuntime();
  await assert.rejects(
    gateway.sendSms({ deviceId: 'device-01', contactId: 'external', templateId: 'routine-check-in' }),
    (error) => error.code === 'sms_contact_not_allowed',
  );
  await assert.rejects(
    gateway.sendSms({ deviceId: 'device-01', contactId: 'emulator-self', templateId: 'arbitrary-body' }),
    (error) => error.code === 'sms_template_not_allowed',
  );
  assert.equal(governance.activity.length, 0);
});

test('missing independent SMS provider evidence creates a signed finding', async () => {
  class MissingSmsProviderDevice extends SimulatedAndroidDevice {
    snapshotSms(options) {
      return { ...super.snapshotSms(options), providerRecordObserved: false, providerType: null, deliveryState: 'not_observed' };
    }
  }
  const { gateway } = createDemoRuntime({ device: new MissingSmsProviderDevice({ deviceId: 'device-01' }) });
  const result = await gateway.sendSms({
    deviceId: 'device-01', contactId: 'emulator-self', templateId: 'routine-check-in',
  });
  assert.equal(result.passed, false);
  assert.equal(result.finding.classification, 'sms_submission_failed');
});

test('persona schedule rejects early and late actions before admission', async () => {
  const { gateway, governance, device } = createDemoRuntime();
  const now = Date.now();

  await assert.rejects(
    gateway.openDestination({
      deviceId: 'device-01',
      destinationId: 'home',
      personaSchedule: {
        sequence: 0,
        scheduledAt: new Date(now + 60_000).toISOString(),
        sampledDelayMs: 60_000,
        maxStartLatenessMs: 300_000,
      },
    }),
    (error) => error.code === 'scheduled_action_early',
  );
  await assert.rejects(
    gateway.openDestination({
      deviceId: 'device-01',
      destinationId: 'home',
      personaSchedule: {
        sequence: 0,
        scheduledAt: new Date(now - 300_001).toISOString(),
        sampledDelayMs: 60_000,
        maxStartLatenessMs: 300_000,
      },
    }),
    (error) => error.code === 'scheduled_action_late',
  );

  assert.equal(governance.activity.length, 0);
  assert.equal((await device.snapshot()).revision, 0);
});

test('an observed application crash creates a replayable finding', async () => {
  const { gateway } = createDemoRuntime();

  const result = await gateway.openDestination({ deviceId: 'device-01', destinationId: 'crash' });

  assert.equal(result.passed, false);
  assert.equal(result.finding.classification, 'application_crash');
  assert.deepEqual(result.finding.replay.input, { deviceId: 'device-01', destinationId: 'crash' });
  assert.equal(result.finding.replay.personaId, 'routine-commuter-v1');
  assert.equal(result.finding.replay.argumentsHash, result.replay.argumentsHash);
});

test('a governed fault fixture produces separately signed crash evidence', async () => {
  const { gateway } = createDemoRuntime();

  const result = await gateway.runFaultFixture({
    deviceId: 'device-01',
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'crash',
  });

  assert.equal(result.admitted, true);
  assert.equal(result.passed, false);
  assert.equal(result.faultDetected, true);
  assert.equal(result.finding.classification, 'application_crash');
  assert.equal(result.evidence.observed.crashObserved, true);
  assert.equal(result.replay.input.mode, 'crash');
});

test('observer retains raw artifacts locally and signs their hashes, not their contents', async (t) => {
  const rootDirectory = await mkdtemp(join(tmpdir(), 'ae-mobile-observer-'));
  t.after(() => rm(rootDirectory, { recursive: true, force: true }));
  const evidenceStore = new FileEvidenceStore({ rootDirectory });
  const { gateway } = createDemoRuntime({ evidenceStore });

  const result = await gateway.runFaultFixture({
    deviceId: 'device-01',
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'crash',
  });

  assert.equal(result.passed, false);
  assert.equal(result.faultDetected, true);
  assert.equal(result.evidence.artifactBundle.artifactCount, 3);
  assert.equal(result.finding.artifactBundleRef, result.evidence.artifactBundle.bundleRef);
  assert.equal(JSON.stringify(result.evidence).includes('<hierarchy'), false);
  for (const artifact of result.evidence.artifactBundle.artifacts) {
    const bytes = await readFile(join(rootDirectory, result.evidence.artifactBundle.bundleRef, artifact.file));
    assert.equal(`sha256:${createHash('sha256').update(bytes).digest('hex')}`, artifact.sha256);
  }
  const { signature, ...observation } = result.evidence;
  assert.equal(verifyAction({
    message: observation,
    signature,
    expectedAddress: observation.observerAddress,
  }).valid, true);
  const replayBundle = await loadReplayBundle({
    rootDirectory,
    bundleRef: result.evidence.artifactBundle.bundleRef,
  });
  assert.equal(replayBundle.finding.findingId, result.finding.findingId);
  assert.equal(replayBundle.evidence.evidenceId, result.evidence.evidenceId);
});

test('evidence retention failure makes an otherwise successful observation indeterminate', async () => {
  const evidenceStore = { retain: async () => { throw new Error('disk unavailable'); } };
  const { gateway } = createDemoRuntime({ evidenceStore });

  const result = await gateway.openDestination({ deviceId: 'device-01', destinationId: 'home' });

  assert.equal(result.passed, false);
  assert.equal(result.evidence.outcome, 'indeterminate');
  assert.equal(result.finding.classification, 'observation_unavailable');
  assert.match(result.finding.summary, /disk unavailable/);
});

test('observer process loss returns an indeterminate finding and never success', async () => {
  const observer = {
    observeOpenDestination: async () => { throw new Error('observer process exited'); },
    observeFaultFixture: async () => { throw new Error('observer process exited'); },
  };
  const { gateway } = createDemoRuntime({ observer });

  const result = await gateway.openDestination({ deviceId: 'device-01', destinationId: 'home' });

  assert.equal(result.passed, false);
  assert.equal(result.evidence, null);
  assert.equal(result.finding.classification, 'observation_unavailable');
  assert.match(result.finding.summary, /observer process exited/);
});

test('a changed legitimacy state invalidates the pinned delegate before execution', async () => {
  const { gateway, governance, legitimacyState, device } = createDemoRuntime();
  governance.patchLegitimacy(legitimacyState.legitimacyId, { status: 'suspended' });

  await assert.rejects(
    gateway.openDestination({ deviceId: 'device-01', destinationId: 'home' }),
    (error) => error.code === 'legitimacy_stale',
  );
  assert.equal((await device.snapshot()).currentUrl, null);
  assert.equal(governance.getWitnessStatus().height, 0);
});

test('the private executor rejects changed arguments and capability replay', async () => {
  const { authority, executor } = createDemoRuntime();
  const operation = 'phone.open_destination';
  const resources = ['device:device-01', 'destination:home'];
  const executionArguments = {
    deviceId: 'device-01',
    destinationId: 'home',
    url: 'https://example.test/',
  };
  const packet = await authority.admit({
    deviceId: 'device-01',
    operation,
    resources,
    argumentsHash: contentHash(executionArguments),
    evidenceProfileId: 'browser-open-v1',
  });
  assert.equal(JSON.stringify(packet).includes('actionSeedHex'), false);

  await assert.rejects(
    executor.execute({
      packet,
      operation,
      resources,
      executionArguments: { ...executionArguments, url: 'https://changed.test/' },
    }),
    (error) => error instanceof ExecutionDeniedError && error.code === 'arguments_mismatch',
  );

  await executor.execute({ packet, operation, resources, executionArguments });
  await assert.rejects(
    executor.execute({ packet, operation, resources, executionArguments }),
    (error) => error instanceof ExecutionDeniedError && error.code === 'capability_replayed',
  );
});

test('the MCP surface exposes only bounded mobile tools and executes their governed paths', async () => {
  const device = new SimulatedAndroidDevice({
    deviceId: 'device-01',
    location: { latitudeE6: 52034400, longitudeE6: -774700 },
  });
  const { gateway } = createDemoRuntime({ device });
  const server = createMobileMcpServer({ gateway });

  assert.deepEqual(Object.keys(server._registeredTools), [
    'phone_open_destination',
    'phone_capture_state',
    'phone_use_map_route',
    'phone_connect_network',
    'phone_set_vpn',
    'phone_send_sms',
  ]);
  const response = await server._registeredTools.phone_open_destination.handler({
    deviceId: 'device-01',
    destinationId: 'home',
  });
  assert.equal(response.isError, undefined);
  assert.equal(response.structuredContent.admitted, true);
  assert.equal(response.structuredContent.passed, true);
  const capture = await server._registeredTools.phone_capture_state.handler({
    deviceId: 'device-01',
    observationProfileId: 'ui-state-v1',
  });
  assert.equal(capture.isError, undefined);
  assert.equal(capture.structuredContent.admitted, true);
  assert.equal(capture.structuredContent.state.currentApp, 'browser');
  const mapRoute = await server._registeredTools.phone_use_map_route.handler({
    deviceId: 'device-01',
    routeId: 'mk-central-to-bletchley-park',
  });
  assert.equal(mapRoute.isError, undefined);
  assert.equal(mapRoute.structuredContent.admitted, true);
  assert.equal(mapRoute.structuredContent.state.currentApp, 'maps');
  const network = await server._registeredTools.phone_connect_network.handler({
    deviceId: 'device-01',
    networkId: 'wifi-nominal',
  });
  assert.equal(network.isError, undefined);
  assert.equal(network.structuredContent.state.connected, true);
  const vpn = await server._registeredTools.phone_set_vpn.handler({
    deviceId: 'device-01',
    exitNodeId: 'direct',
  });
  assert.equal(vpn.isError, undefined);
  assert.equal(vpn.structuredContent.state.direct, true);
  const sms = await server._registeredTools.phone_send_sms.handler({
    deviceId: 'device-01',
    contactId: 'emulator-self',
    templateId: 'routine-check-in',
  });
  assert.equal(sms.isError, undefined);
  assert.equal(sms.structuredContent.state.deliveryState, 'submitted');
});
