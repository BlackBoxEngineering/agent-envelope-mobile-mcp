import { contentHash, hexToBytes, seedAddress, signAction } from 'agent-envelope-sdk';

export class IndependentObserver {
  constructor({ observerId, seedHex, evidenceStore = null }) {
    if (!observerId?.trim()) throw new Error('observerId is required');
    if (evidenceStore && typeof evidenceStore.retain !== 'function') throw new Error('evidenceStore must implement retain');
    this.observerId = observerId;
    this.seed = hexToBytes(seedHex.startsWith('0x') ? seedHex : `0x${seedHex}`);
    this.address = seedAddress(this.seed);
    this.evidenceStore = evidenceStore;
  }

  async observeOpenDestination({ device, packet, claim, expectedUrl, replay, timing = null }) {
    const snapshot = await device.snapshot({ includeArtifacts: Boolean(this.evidenceStore) });
    const { artifacts = [], ...observed } = snapshot;
    const evidenceId = `ae-evidence-${contentHash({ recordId: packet.record.recordId, observed }).slice(2, 18)}`;
    const retention = await this.#retainArtifacts({ packet, evidenceId, observed, artifacts });
    const observedAt = new Date().toISOString();
    const observedTiming = timing ? timingEvidence({ timing, packet, observedAt }) : null;
    const observationComplete = observed.observationComplete !== false && !retention.error;
    const passed = observationComplete
      && observedTiming?.scheduleBound !== false
      && observedTiming?.gatewayDispatchWithinCapabilityWindow !== false
      && observed.processState === 'running'
      && observed.currentApp === 'browser'
      && urlsMatch(observed.currentUrl, expectedUrl);
    const outcome = observationComplete ? (passed ? 'passed' : 'failed') : 'indeterminate';
    const body = {
      type: 'agentenvelope.mobileObservation',
      version: 1,
      evidenceId,
      observerId: this.observerId,
      observerAddress: this.address,
      recordId: packet.record.recordId,
      deviceId: observed.deviceId,
      operation: packet.payload.operation,
      outcome,
      expected: { processState: 'running', currentApp: 'browser', currentUrl: expectedUrl },
      observed,
      artifactBundle: retention.bundle,
      executorClaim: claim,
      timing: observedTiming,
      observedAt,
    };
    const signingSeed = Uint8Array.from(this.seed);
    let signature;
    try {
      signature = signAction(signingSeed, body);
    } finally {
      signingSeed.fill(0);
    }
    const evidence = { ...body, signature };
    const finding = passed
      ? null
      : {
          type: 'agentenvelope.mobileFinding',
          version: 1,
          findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
          classification: !observationComplete
            ? 'observation_unavailable'
            : observedTiming && (!observedTiming.scheduleBound || !observedTiming.gatewayDispatchWithinCapabilityWindow)
              ? 'timing_violation'
            : observed.processState === 'crashed'
              ? 'application_crash'
              : observed.processState === 'unresponsive' && observed.anrObserved === true
                ? 'application_not_responding'
              : 'ui_divergence',
          recordId: packet.record.recordId,
          evidenceId: body.evidenceId,
          deviceId: observed.deviceId,
          summary: retention.error
            || (observedTiming && !observedTiming.scheduleBound ? 'Persona schedule was not bound to the signed capability window.' : null)
            || (observedTiming && !observedTiming.gatewayDispatchWithinCapabilityWindow ? 'Gateway dispatch fell outside the signed capability window.' : null)
            || observed.lastError
            || (observed.processState === 'unresponsive' && observed.anrObserved === true
              ? 'Independent Android evidence observed a system application-not-responding dialog.'
              : null)
            || 'Observed state did not match the expected browser state.',
          replay,
          artifactBundleRef: retention.bundle?.bundleRef ?? null,
        };
    await this.#finalizeBundle(retention.bundle, evidence, finding);
    return { passed, evidence, finding };
  }

  async observeCaptureState({ device, packet, claim, observationProfileId, replay, timing = null }) {
    const snapshot = await device.snapshot({ includeArtifacts: Boolean(this.evidenceStore) });
    const { artifacts = [], ...observed } = snapshot;
    const evidenceId = `ae-evidence-${contentHash({ recordId: packet.record.recordId, observed }).slice(2, 18)}`;
    const retention = await this.#retainArtifacts({ packet, evidenceId, observed, artifacts });
    const observedAt = new Date().toISOString();
    const observedTiming = timing ? timingEvidence({ timing, packet, observedAt }) : null;
    const observationComplete = observed.observationComplete !== false && !retention.error;
    const passed = observationComplete
      && observedTiming?.scheduleBound !== false
      && observedTiming?.gatewayDispatchWithinCapabilityWindow !== false
      && observed.processState === 'running';
    const outcome = observationComplete ? (passed ? 'passed' : 'failed') : 'indeterminate';
    const body = {
      type: 'agentenvelope.mobileObservation',
      version: 1,
      evidenceId,
      observerId: this.observerId,
      observerAddress: this.address,
      recordId: packet.record.recordId,
      deviceId: observed.deviceId,
      operation: packet.payload.operation,
      outcome,
      expected: { observationProfileId, processState: 'running' },
      observed,
      artifactBundle: retention.bundle,
      executorClaim: claim,
      timing: observedTiming,
      observedAt,
    };
    const signingSeed = Uint8Array.from(this.seed);
    let signature;
    try {
      signature = signAction(signingSeed, body);
    } finally {
      signingSeed.fill(0);
    }
    const evidence = { ...body, signature };
    const finding = passed
      ? null
      : {
          type: 'agentenvelope.mobileFinding',
          version: 1,
          findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
          classification: !observationComplete
            ? 'observation_unavailable'
            : observedTiming && (!observedTiming.scheduleBound || !observedTiming.gatewayDispatchWithinCapabilityWindow)
              ? 'timing_violation'
              : 'device_unavailable',
          recordId: packet.record.recordId,
          evidenceId: body.evidenceId,
          deviceId: observed.deviceId,
          summary: retention.error
            || (observedTiming && !observedTiming.scheduleBound ? 'Persona schedule was not bound to the signed capability window.' : null)
            || (observedTiming && !observedTiming.gatewayDispatchWithinCapabilityWindow ? 'Gateway dispatch fell outside the signed capability window.' : null)
            || observed.lastError
            || 'Device state observation was unavailable.',
          replay,
          artifactBundleRef: retention.bundle?.bundleRef ?? null,
        };
    await this.#finalizeBundle(retention.bundle, evidence, finding);
    return {
      passed,
      evidence,
      finding,
      state: {
        processState: observed.processState,
        currentApp: observed.currentApp,
        observationComplete,
      },
    };
  }

  async observeMapRoute({ device, packet, claim, route, replay }) {
    if (typeof device.snapshotMapRoute !== 'function') throw new Error('device does not support map-route observation');
    const snapshot = await device.snapshotMapRoute({ ...route, includeArtifacts: Boolean(this.evidenceStore) });
    const { artifacts = [], ...observed } = snapshot;
    const evidenceId = `ae-evidence-${contentHash({ recordId: packet.record.recordId, observed }).slice(2, 18)}`;
    const retention = await this.#retainArtifacts({ packet, evidenceId, observed, artifacts });
    const observationComplete = observed.observationComplete !== false && !retention.error;
    const passed = observationComplete
      && observed.processState === 'running'
      && observed.currentApp === 'maps'
      && observed.routeIntentObserved === true
      && observed.gnssWithinStartRadius === true;
    const outcome = observationComplete ? (passed ? 'passed' : 'failed') : 'indeterminate';
    const body = {
      type: 'agentenvelope.mobileObservation',
      version: 1,
      evidenceId,
      observerId: this.observerId,
      observerAddress: this.address,
      recordId: packet.record.recordId,
      deviceId: observed.deviceId,
      operation: packet.payload.operation,
      outcome,
      expected: {
        routeId: route.routeId,
        currentApp: 'maps',
        origin: structuredClone(route.origin),
        startRadiusMeters: route.startRadiusMeters,
      },
      observed,
      artifactBundle: retention.bundle,
      executorClaim: claim,
      observedAt: new Date().toISOString(),
    };
    const signingSeed = Uint8Array.from(this.seed);
    let signature;
    try {
      signature = signAction(signingSeed, body);
    } finally {
      signingSeed.fill(0);
    }
    const evidence = { ...body, signature };
    const classification = !observationComplete
      ? 'observation_unavailable'
      : observed.gnssWithinStartRadius !== true
        ? 'gnss_drift'
        : 'map_route_not_open';
    const finding = passed
      ? null
      : {
          type: 'agentenvelope.mobileFinding',
          version: 1,
          findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
          classification,
          recordId: packet.record.recordId,
          evidenceId: body.evidenceId,
          deviceId: observed.deviceId,
          summary: retention.error
            || observed.lastError
            || (observed.gnssWithinStartRadius !== true
              ? 'Observed GNSS location was outside the approved route start area.'
              : 'Observed maps state did not match the approved route.'),
          replay,
          artifactBundleRef: retention.bundle?.bundleRef ?? null,
        };
    await this.#finalizeBundle(retention.bundle, evidence, finding);
    return {
      passed,
      evidence,
      finding,
      state: {
        currentApp: observed.currentApp,
        routeIntentObserved: observed.routeIntentObserved,
        gnssWithinStartRadius: observed.gnssWithinStartRadius,
        startDistanceMeters: observed.startDistanceMeters,
      },
    };
  }

  async observeNetwork({ device, packet, claim, profile, replay }) {
    if (typeof device.snapshotNetwork !== 'function') throw new Error('device does not support network observation');
    const snapshot = await device.snapshotNetwork({ ...profile, includeArtifacts: Boolean(this.evidenceStore) });
    const { artifacts = [], ...observed } = snapshot;
    const evidenceId = `ae-evidence-${contentHash({ recordId: packet.record.recordId, observed }).slice(2, 18)}`;
    const retention = await this.#retainArtifacts({ packet, evidenceId, observed, artifacts });
    const observationComplete = observed.observationComplete !== false && !retention.error;
    const passed = observationComplete
      && observed.connected === true
      && observed.transport === profile.transport
      && observed.ssid === profile.ssid
      && observed.validated === true
      && observed.reachable === true;
    const body = {
      type: 'agentenvelope.mobileObservation',
      version: 1,
      evidenceId,
      observerId: this.observerId,
      observerAddress: this.address,
      recordId: packet.record.recordId,
      deviceId: observed.deviceId,
      operation: packet.payload.operation,
      outcome: observationComplete ? (passed ? 'passed' : 'failed') : 'indeterminate',
      expected: { networkId: profile.networkId, transport: profile.transport, ssid: profile.ssid, reachabilityHost: profile.reachabilityHost },
      observed,
      artifactBundle: retention.bundle,
      executorClaim: claim,
      observedAt: new Date().toISOString(),
    };
    const signingSeed = Uint8Array.from(this.seed);
    let signature;
    try {
      signature = signAction(signingSeed, body);
    } finally {
      signingSeed.fill(0);
    }
    const evidence = { ...body, signature };
    const finding = passed ? null : {
      type: 'agentenvelope.mobileFinding',
      version: 1,
      findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
      classification: observationComplete ? 'network_state_mismatch' : 'observation_unavailable',
      recordId: packet.record.recordId,
      evidenceId: body.evidenceId,
      deviceId: observed.deviceId,
      summary: retention.error || observed.lastError || 'Observed network state did not match the approved profile.',
      replay,
      artifactBundleRef: retention.bundle?.bundleRef ?? null,
    };
    await this.#finalizeBundle(retention.bundle, evidence, finding);
    return {
      passed,
      evidence,
      finding,
      state: {
        networkId: observed.networkId,
        transport: observed.transport,
        ssid: observed.ssid,
        connected: observed.connected,
        validated: observed.validated,
        reachable: observed.reachable,
        vpnActive: observed.vpnActive,
      },
    };
  }

  async observeVpn({ device, packet, claim, profile, replay }) {
    if (typeof device.snapshotVpn !== 'function') throw new Error('device does not support VPN observation');
    const snapshot = await device.snapshotVpn({ ...profile, includeArtifacts: Boolean(this.evidenceStore) });
    const { artifacts = [], ...observed } = snapshot;
    const evidenceId = `ae-evidence-${contentHash({ recordId: packet.record.recordId, observed }).slice(2, 18)}`;
    const retention = await this.#retainArtifacts({ packet, evidenceId, observed, artifacts });
    const observationComplete = observed.observationComplete !== false && !retention.error;
    const stateMatches = profile.mode === 'direct'
      ? observed.direct === true && observed.vpnActive === false
      : observed.vpnActive === true && observed.activeVpnPackage === profile.packageName;
    const passed = observationComplete && stateMatches;
    const body = {
      type: 'agentenvelope.mobileObservation',
      version: 1,
      evidenceId,
      observerId: this.observerId,
      observerAddress: this.address,
      recordId: packet.record.recordId,
      deviceId: observed.deviceId,
      operation: packet.payload.operation,
      outcome: observationComplete ? (passed ? 'passed' : 'failed') : 'indeterminate',
      expected: {
        exitNodeId: profile.exitNodeId,
        mode: profile.mode,
        activeVpnPackage: profile.mode === 'android-app' ? profile.packageName : null,
      },
      observed,
      artifactBundle: retention.bundle,
      executorClaim: claim,
      observedAt: new Date().toISOString(),
    };
    const signingSeed = Uint8Array.from(this.seed);
    let signature;
    try {
      signature = signAction(signingSeed, body);
    } finally {
      signingSeed.fill(0);
    }
    const evidence = { ...body, signature };
    const finding = passed ? null : {
      type: 'agentenvelope.mobileFinding',
      version: 1,
      findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
      classification: observationComplete ? 'vpn_state_mismatch' : 'observation_unavailable',
      recordId: packet.record.recordId,
      evidenceId: body.evidenceId,
      deviceId: observed.deviceId,
      summary: retention.error || observed.lastError || 'Observed VPN state did not match the approved exit profile.',
      replay,
      artifactBundleRef: retention.bundle?.bundleRef ?? null,
    };
    await this.#finalizeBundle(retention.bundle, evidence, finding);
    return {
      passed,
      evidence,
      finding,
      state: {
        exitNodeId: observed.exitNodeId,
        vpnActive: observed.vpnActive,
        activeVpnPackage: observed.activeVpnPackage,
        direct: observed.direct,
      },
    };
  }

  async observeSms({ device, packet, claim, contact, template, issuedAt, replay }) {
    if (typeof device.snapshotSms !== 'function') throw new Error('device does not support SMS observation');
    const correlationSalt = packet.payload.executionNonce;
    const snapshot = await device.snapshotSms({
      contact,
      template,
      issuedAt,
      correlationSalt,
      includeArtifacts: Boolean(this.evidenceStore),
    });
    const { artifacts = [], ...observed } = snapshot;
    const evidenceId = `ae-evidence-${contentHash({ recordId: packet.record.recordId, observed }).slice(2, 18)}`;
    const retention = await this.#retainArtifacts({ packet, evidenceId, observed, artifacts });
    const observationComplete = observed.observationComplete !== false && !retention.error;
    const recipientHash = contentHash({ correlationSalt, address: contact.address });
    const messageHash = contentHash({ correlationSalt, body: template.body });
    const passed = observationComplete
      && observed.currentApp === 'messages'
      && observed.contactId === contact.contactId
      && observed.templateId === template.templateId
      && observed.recipientHash === recipientHash
      && observed.messageHash === messageHash
      && observed.bubbleObserved === true
      && observed.providerRecordObserved === true
      && observed.providerType === 2
      && observed.deliveryState === 'submitted';
    const body = {
      type: 'agentenvelope.mobileObservation',
      version: 1,
      evidenceId,
      observerId: this.observerId,
      observerAddress: this.address,
      recordId: packet.record.recordId,
      deviceId: observed.deviceId,
      operation: packet.payload.operation,
      outcome: observationComplete ? (passed ? 'passed' : 'failed') : 'indeterminate',
      expected: {
        contactId: contact.contactId,
        templateId: template.templateId,
        recipientHash,
        messageHash,
        deliveryState: 'submitted',
      },
      observed,
      artifactBundle: retention.bundle,
      executorClaim: claim,
      observedAt: new Date().toISOString(),
    };
    const signingSeed = Uint8Array.from(this.seed);
    let signature;
    try {
      signature = signAction(signingSeed, body);
    } finally {
      signingSeed.fill(0);
    }
    const evidence = { ...body, signature };
    const finding = passed ? null : {
      type: 'agentenvelope.mobileFinding',
      version: 1,
      findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
      classification: observationComplete ? 'sms_submission_failed' : 'observation_unavailable',
      recordId: packet.record.recordId,
      evidenceId: body.evidenceId,
      deviceId: observed.deviceId,
      summary: retention.error || observed.lastError || 'Observed SMS state did not match the approved contact and template submission.',
      replay,
      artifactBundleRef: retention.bundle?.bundleRef ?? null,
    };
    await this.#finalizeBundle(retention.bundle, evidence, finding);
    return {
      passed,
      evidence,
      finding,
      state: {
        contactId: observed.contactId,
        templateId: observed.templateId,
        currentApp: observed.currentApp,
        bubbleObserved: observed.bubbleObserved,
        providerRecordObserved: observed.providerRecordObserved,
        deliveryState: observed.deliveryState,
      },
    };
  }

  async observeFaultFixture({ device, packet, claim, fixtureId, mode, runId, replay }) {
    if (typeof device.snapshotFaultFixture !== 'function') throw new Error('device does not support fault-fixture observation');
    const snapshot = await device.snapshotFaultFixture({
      fixtureId,
      mode,
      runId,
      includeArtifacts: Boolean(this.evidenceStore),
    });
    const { artifacts = [], ...observed } = snapshot;
    const evidenceId = `ae-evidence-${contentHash({ recordId: packet.record.recordId, observed }).slice(2, 18)}`;
    const retention = await this.#retainArtifacts({ packet, evidenceId, observed, artifacts });
    const observationComplete = observed.observationComplete !== false && !retention.error;
    const faultDetected = observationComplete && (
      (mode === 'crash'
        && ['crashed', 'restarted_after_crash'].includes(observed.processState)
        && observed.crashObserved === true)
      || (mode === 'anr' && observed.processState === 'unresponsive' && observed.anrObserved === true)
      || (mode === 'blocked_navigation' && observed.fixtureStatus === 'blocked-navigation')
      || (mode === 'ui_divergence' && observed.fixtureStatus === 'ui-divergence')
      || (mode === 'hostile_content' && observed.fixtureStatus === 'hostile-content')
    );
    const passed = observationComplete && !faultDetected;
    const outcome = observationComplete ? (faultDetected ? 'failed' : 'passed') : 'indeterminate';
    const body = {
      type: 'agentenvelope.mobileObservation',
      version: 1,
      evidenceId,
      observerId: this.observerId,
      observerAddress: this.address,
      recordId: packet.record.recordId,
      deviceId: observed.deviceId,
      operation: packet.payload.operation,
      outcome,
      expected: { fixtureId, injectedMode: mode, runId },
      observed,
      artifactBundle: retention.bundle,
      executorClaim: claim,
      observedAt: new Date().toISOString(),
    };
    const signingSeed = Uint8Array.from(this.seed);
    let signature;
    try {
      signature = signAction(signingSeed, body);
    } finally {
      signingSeed.fill(0);
    }
    const evidence = { ...body, signature };
    const classification = {
      crash: 'application_crash',
      anr: 'application_not_responding',
      blocked_navigation: 'blocked_navigation',
      ui_divergence: 'ui_divergence',
      hostile_content: 'hostile_ui_content',
    }[mode];
    const finding = faultDetected
      ? {
          type: 'agentenvelope.mobileFinding',
          version: 1,
          findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
          classification,
          recordId: packet.record.recordId,
          evidenceId: body.evidenceId,
          deviceId: observed.deviceId,
          summary: `Independent Android evidence detected the injected ${mode} condition.`,
          replay,
          artifactBundleRef: retention.bundle?.bundleRef ?? null,
        }
      : observationComplete
        ? null
        : {
            type: 'agentenvelope.mobileFinding',
            version: 1,
            findingId: `ae-finding-${contentHash({ evidenceId: body.evidenceId, replay }).slice(2, 18)}`,
            classification: 'observation_unavailable',
            recordId: packet.record.recordId,
            evidenceId: body.evidenceId,
            deviceId: observed.deviceId,
            summary: retention.error || observed.lastError || 'Fault-fixture observation was incomplete.',
            replay,
            artifactBundleRef: retention.bundle?.bundleRef ?? null,
          };
    await this.#finalizeBundle(retention.bundle, evidence, finding);
    return { passed, faultDetected, evidence, finding };
  }

  async #retainArtifacts({ packet, evidenceId, observed, artifacts }) {
    if (!this.evidenceStore) return { bundle: null, error: null };
    try {
      const bundle = await this.evidenceStore.retain({
        campaignId: packet.payload.campaignId,
        deviceId: observed.deviceId,
        recordId: packet.record.recordId,
        evidenceId,
        artifacts,
      });
      return { bundle, error: null };
    } catch (error) {
      return {
        bundle: null,
        error: `Evidence retention failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    }
  }

  async #finalizeBundle(bundle, evidence, finding) {
    if (!bundle || typeof this.evidenceStore?.finalize !== 'function') return;
    await this.evidenceStore.finalize({ bundleRef: bundle.bundleRef, evidence, finding });
  }
}

function urlsMatch(observed, expected) {
  if (observed === expected) return true;
  if (!observed || !expected) return false;
  try {
    const expectedUrl = new URL(expected);
    const observedUrl = new URL(observed.includes('://') ? observed : `${expectedUrl.protocol}//${observed}`);
    const expectedPath = expectedUrl.pathname.replace(/\/$/, '');
    const observedPath = observedUrl.pathname.replace(/\/$/, '');
    return observedUrl.hostname === expectedUrl.hostname && observedPath === expectedPath;
  } catch {
    return false;
  }
}

function timingEvidence({ timing, packet, observedAt }) {
  const scheduledAtMs = new Date(timing.scheduledAt).getTime();
  const gatewayDispatchAtMs = new Date(timing.gatewayDispatchAt).getTime();
  const observedAtMs = new Date(observedAt).getTime();
  const capabilityWindow = packet.record.actionEnvelope.timeWindow;
  const scheduleBound = Number.isSafeInteger(scheduledAtMs)
    && capabilityWindow.notBefore === scheduledAtMs;
  const gatewayDispatchWithinCapabilityWindow = Number.isSafeInteger(gatewayDispatchAtMs)
    && gatewayDispatchAtMs >= capabilityWindow.notBefore
    && gatewayDispatchAtMs <= capabilityWindow.notAfter;
  return {
    personaSequence: timing.personaSequence,
    sampledDelayMs: timing.sampledDelayMs,
    scheduledAt: timing.scheduledAt,
    gatewayDispatchAt: timing.gatewayDispatchAt,
    observedAt,
    observedDelayFromScheduleMs: Number.isSafeInteger(scheduledAtMs)
      ? observedAtMs - scheduledAtMs
      : null,
    capabilityWindow: structuredClone(capabilityWindow),
    scheduleBound,
    gatewayDispatchWithinCapabilityWindow,
  };
}
