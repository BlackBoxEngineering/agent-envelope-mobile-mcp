import { randomUUID } from 'node:crypto';

import { contentHash } from 'agent-envelope-sdk';

import { AdmissionDeniedError } from './errors.js';
import { validateMapRoute } from './device/map-route.js';
import { validateNetworkProfile } from './device/network-profile.js';
import { validateSmsContact, validateSmsTemplate } from './device/sms-profile.js';
import { validateVpnProfile } from './device/vpn-profile.js';

const ASSIGNMENT_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;

function observerUnavailable({ packet, deviceId, replay, error }) {
  return {
    passed: false,
    faultDetected: false,
    evidence: null,
    finding: {
      type: 'agentenvelope.mobileFinding',
      version: 1,
      findingId: `ae-finding-${contentHash({ recordId: packet.record.recordId, classification: 'observation_unavailable' }).slice(2, 18)}`,
      classification: 'observation_unavailable',
      recordId: packet.record.recordId,
      evidenceId: null,
      deviceId,
      summary: `Independent observer unavailable: ${error instanceof Error ? error.message : 'unknown observer error'}`,
      replay,
      artifactBundleRef: null,
    },
  };
}

export class MobileMcpGateway {
  constructor({ campaignId, destinations, routes = {}, networks = {}, vpnExits = {}, smsContacts = {}, smsTemplates = {}, observationProfiles = ['ui-state-v1'], faultFixtures = { 'agent-envelope-fault-v1': ['crash', 'anr', 'blocked_navigation', 'ui_divergence', 'hostile_content'] }, clock = () => Date.now() }) {
    if (!campaignId?.trim()) throw new Error('campaignId is required');
    this.campaignId = campaignId;
    this.destinations = new Map(Object.entries(destinations ?? {}));
    this.routes = new Map(Object.entries(routes ?? {}).map(([routeId, route]) => [routeId, validateMapRoute(route, routeId)]));
    this.networks = new Map(Object.entries(networks ?? {}).map(([networkId, profile]) => [networkId, validateNetworkProfile(profile, networkId)]));
    this.vpnExits = new Map(Object.entries(vpnExits ?? {}).map(([exitNodeId, profile]) => [exitNodeId, validateVpnProfile(profile, exitNodeId)]));
    this.smsContacts = new Map(Object.entries(smsContacts ?? {}).map(([contactId, contact]) => [contactId, validateSmsContact(contact, contactId)]));
    this.smsTemplates = new Map(Object.entries(smsTemplates ?? {}).map(([templateId, template]) => [templateId, validateSmsTemplate(template, templateId)]));
    this.observationProfiles = new Set(observationProfiles);
    this.faultFixtures = new Map(Object.entries(faultFixtures ?? {}).map(([fixtureId, modes]) => [fixtureId, new Set(modes)]));
    this.devices = new Map();
    this.assignments = new Map();
    this.deviceControl = new Map();
    this.campaignActive = true;
    this.clock = clock;
  }

  registerDevice({ device, executor, authority, observer, personaId = 'routine-commuter-v1', personaSeed = 'demo-seed-1' }) {
    if (this.devices.has(device.deviceId)) throw new Error(`device is already registered: ${device.deviceId}`);
    this.devices.set(device.deviceId, { device, executor, authority, observer });
    this.assignments.set(device.deviceId, { personaId, personaSeed });
    this.deviceControl.set(device.deviceId, { status: 'active' });
  }

  assignDevice({ deviceId, personaId, personaSeed }) {
    this.#deviceControl(deviceId);
    if (!ASSIGNMENT_ID.test(personaId ?? '')) throw new Error('device personaId is invalid');
    if (typeof personaSeed !== 'string' || !personaSeed || personaSeed.length > 256) throw new Error('device personaSeed is invalid');
    this.assignments.set(deviceId, { personaId, personaSeed });
  }

  pause() {
    this.campaignActive = false;
  }

  resume() {
    this.campaignActive = true;
  }

  isActive() {
    return this.campaignActive;
  }

  pauseDevice(deviceId) {
    const control = this.#deviceControl(deviceId);
    if (control.status !== 'revoked') control.status = 'paused';
  }

  resumeDevice(deviceId) {
    const control = this.#deviceControl(deviceId);
    if (control.status === 'revoked') throw new AdmissionDeniedError('revoked device cannot resume', { code: 'device_revoked' });
    control.status = 'active';
  }

  revokeDevice(deviceId) {
    this.#deviceControl(deviceId).status = 'revoked';
  }

  isDeviceActive(deviceId) {
    return this.campaignActive && this.deviceControl.get(deviceId)?.status === 'active';
  }

  async openDestination({ deviceId, destinationId, personaSchedule = null }) {
    const runtime = this.devices.get(deviceId);
    if (!runtime) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    const url = this.destinations.get(destinationId);
    if (!url) throw new AdmissionDeniedError('destination is not allowlisted', { code: 'destination_not_allowed' });
    this.#assertActive(deviceId);

    const operation = 'phone.open_destination';
    const resources = [`device:${deviceId}`, `destination:${destinationId}`];
    const executionArguments = { deviceId, destinationId, url };
    const argumentsHash = contentHash(executionArguments);
    const assignment = this.assignments.get(deviceId);
    const packet = await runtime.authority.admit({
      deviceId,
      operation,
      resources,
      argumentsHash,
      evidenceProfileId: 'browser-open-v1',
      schedule: personaSchedule,
    });
    const gatewayDispatchAt = new Date(this.clock()).toISOString();
    const claim = await runtime.executor.execute({ packet, operation, resources, executionArguments });
    const timing = personaSchedule ? {
      personaSequence: personaSchedule.sequence,
      sampledDelayMs: personaSchedule.sampledDelayMs,
      scheduledAt: new Date(personaSchedule.scheduledAt).toISOString(),
      maxStartLatenessMs: personaSchedule.maxStartLatenessMs,
      gatewayDispatchAt,
      capabilityWindow: structuredClone(packet.record.actionEnvelope.timeWindow),
    } : null;
    const replay = {
      campaignId: this.campaignId,
      personaId: assignment.personaId,
      personaSeed: assignment.personaSeed,
      tool: 'phone_open_destination',
      input: { deviceId, destinationId },
      actionIndex: packet.payload.actionIndex,
      argumentsHash,
      timing,
    };
    let observation;
    try {
      observation = await runtime.observer.observeOpenDestination({
        device: runtime.device,
        packet,
        claim,
        expectedUrl: url,
        replay,
        timing,
      });
    } catch (error) {
      observation = observerUnavailable({ packet, deviceId, replay, error });
    }
    return {
      type: 'agentenvelope.mobileToolResult',
      version: 1,
      admitted: true,
      passed: observation.passed,
      campaignId: this.campaignId,
      deviceId,
      operation,
      recordId: packet.record.recordId,
      actionIndex: packet.payload.actionIndex,
      evidence: observation.evidence,
      finding: observation.finding,
      replay,
      timing,
    };
  }

  async captureState({ deviceId, observationProfileId, personaSchedule = null }) {
    const runtime = this.devices.get(deviceId);
    if (!runtime) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    if (!this.observationProfiles.has(observationProfileId)) {
      throw new AdmissionDeniedError('observation profile is not allowlisted', { code: 'observation_profile_not_allowed' });
    }
    this.#assertActive(deviceId);

    const operation = 'phone.capture_state';
    const resources = [`device:${deviceId}`, `observation-profile:${observationProfileId}`];
    const executionArguments = { deviceId, observationProfileId };
    const argumentsHash = contentHash(executionArguments);
    const assignment = this.assignments.get(deviceId);
    const packet = await runtime.authority.admit({
      deviceId,
      operation,
      resources,
      argumentsHash,
      evidenceProfileId: observationProfileId,
      schedule: personaSchedule,
    });
    const gatewayDispatchAt = new Date(this.clock()).toISOString();
    const claim = await runtime.executor.execute({ packet, operation, resources, executionArguments });
    const timing = personaSchedule ? {
      personaSequence: personaSchedule.sequence,
      sampledDelayMs: personaSchedule.sampledDelayMs,
      scheduledAt: new Date(personaSchedule.scheduledAt).toISOString(),
      maxStartLatenessMs: personaSchedule.maxStartLatenessMs,
      gatewayDispatchAt,
      capabilityWindow: structuredClone(packet.record.actionEnvelope.timeWindow),
    } : null;
    const replay = {
      campaignId: this.campaignId,
      personaId: assignment.personaId,
      personaSeed: assignment.personaSeed,
      tool: 'phone_capture_state',
      input: { deviceId, observationProfileId },
      actionIndex: packet.payload.actionIndex,
      argumentsHash,
      timing,
    };
    let observation;
    try {
      observation = await runtime.observer.observeCaptureState({
        device: runtime.device,
        packet,
        claim,
        observationProfileId,
        replay,
        timing,
      });
    } catch (error) {
      observation = observerUnavailable({ packet, deviceId, replay, error });
    }
    return {
      type: 'agentenvelope.mobileToolResult',
      version: 1,
      admitted: true,
      passed: observation.passed,
      campaignId: this.campaignId,
      deviceId,
      operation,
      recordId: packet.record.recordId,
      actionIndex: packet.payload.actionIndex,
      state: observation.state ?? null,
      evidence: observation.evidence,
      finding: observation.finding,
      replay,
      timing,
    };
  }

  async useMapRoute({ deviceId, routeId }) {
    const runtime = this.devices.get(deviceId);
    if (!runtime) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    const route = this.routes.get(routeId);
    if (!route) throw new AdmissionDeniedError('map route is not allowlisted', { code: 'route_not_allowed' });
    this.#assertActive(deviceId);

    const operation = 'phone.use_map_route';
    const resources = [`device:${deviceId}`, `route:${routeId}`];
    const executionArguments = { deviceId, ...structuredClone(route) };
    const argumentsHash = contentHash(executionArguments);
    const assignment = this.assignments.get(deviceId);
    const packet = await runtime.authority.admit({
      deviceId,
      operation,
      resources,
      argumentsHash,
      evidenceProfileId: 'map-route-v1',
    });
    const claim = await runtime.executor.execute({ packet, operation, resources, executionArguments });
    const replay = {
      campaignId: this.campaignId,
      personaId: assignment.personaId,
      personaSeed: assignment.personaSeed,
      tool: 'phone_use_map_route',
      input: { deviceId, routeId },
      actionIndex: packet.payload.actionIndex,
      argumentsHash,
    };
    let observation;
    try {
      observation = await runtime.observer.observeMapRoute({
        device: runtime.device,
        packet,
        claim,
        route,
        replay,
      });
    } catch (error) {
      observation = observerUnavailable({ packet, deviceId, replay, error });
    }
    return {
      type: 'agentenvelope.mobileToolResult',
      version: 1,
      admitted: true,
      passed: observation.passed,
      campaignId: this.campaignId,
      deviceId,
      operation,
      recordId: packet.record.recordId,
      actionIndex: packet.payload.actionIndex,
      state: observation.state ?? null,
      evidence: observation.evidence,
      finding: observation.finding,
      replay,
    };
  }

  async connectNetwork({ deviceId, networkId }) {
    const runtime = this.devices.get(deviceId);
    if (!runtime) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    const profile = this.networks.get(networkId);
    if (!profile) throw new AdmissionDeniedError('network profile is not allowlisted', { code: 'network_not_allowed' });
    this.#assertActive(deviceId);

    const operation = 'phone.connect_network';
    const resources = [`device:${deviceId}`, `network:${networkId}`];
    const executionArguments = { deviceId, ...structuredClone(profile) };
    const argumentsHash = contentHash(executionArguments);
    const assignment = this.assignments.get(deviceId);
    const packet = await runtime.authority.admit({
      deviceId,
      operation,
      resources,
      argumentsHash,
      evidenceProfileId: 'network-state-v1',
    });
    const claim = await runtime.executor.execute({ packet, operation, resources, executionArguments });
    const replay = {
      campaignId: this.campaignId,
      personaId: assignment.personaId,
      personaSeed: assignment.personaSeed,
      tool: 'phone_connect_network',
      input: { deviceId, networkId },
      actionIndex: packet.payload.actionIndex,
      argumentsHash,
    };
    let observation;
    try {
      observation = await runtime.observer.observeNetwork({ device: runtime.device, packet, claim, profile, replay });
    } catch (error) {
      observation = observerUnavailable({ packet, deviceId, replay, error });
    }
    return {
      type: 'agentenvelope.mobileToolResult',
      version: 1,
      admitted: true,
      passed: observation.passed,
      campaignId: this.campaignId,
      deviceId,
      operation,
      recordId: packet.record.recordId,
      actionIndex: packet.payload.actionIndex,
      state: observation.state ?? null,
      evidence: observation.evidence,
      finding: observation.finding,
      replay,
    };
  }

  async setVpn({ deviceId, exitNodeId }) {
    const runtime = this.devices.get(deviceId);
    if (!runtime) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    const profile = this.vpnExits.get(exitNodeId);
    if (!profile) throw new AdmissionDeniedError('VPN exit is not allowlisted', { code: 'vpn_exit_not_allowed' });
    this.#assertActive(deviceId);

    const operation = 'phone.set_vpn';
    const resources = [`device:${deviceId}`, `vpn-exit:${exitNodeId}`];
    const executionArguments = { deviceId, ...structuredClone(profile) };
    const argumentsHash = contentHash(executionArguments);
    const assignment = this.assignments.get(deviceId);
    const packet = await runtime.authority.admit({
      deviceId,
      operation,
      resources,
      argumentsHash,
      evidenceProfileId: 'vpn-state-v1',
    });
    const claim = await runtime.executor.execute({ packet, operation, resources, executionArguments });
    const replay = {
      campaignId: this.campaignId,
      personaId: assignment.personaId,
      personaSeed: assignment.personaSeed,
      tool: 'phone_set_vpn',
      input: { deviceId, exitNodeId },
      actionIndex: packet.payload.actionIndex,
      argumentsHash,
    };
    let observation;
    try {
      observation = await runtime.observer.observeVpn({ device: runtime.device, packet, claim, profile, replay });
    } catch (error) {
      observation = observerUnavailable({ packet, deviceId, replay, error });
    }
    return {
      type: 'agentenvelope.mobileToolResult',
      version: 1,
      admitted: true,
      passed: observation.passed,
      campaignId: this.campaignId,
      deviceId,
      operation,
      recordId: packet.record.recordId,
      actionIndex: packet.payload.actionIndex,
      state: observation.state ?? null,
      evidence: observation.evidence,
      finding: observation.finding,
      replay,
    };
  }

  async sendSms({ deviceId, contactId, templateId }) {
    const runtime = this.devices.get(deviceId);
    if (!runtime) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    const contact = this.smsContacts.get(contactId);
    if (!contact) throw new AdmissionDeniedError('SMS contact is not allowlisted', { code: 'sms_contact_not_allowed' });
    const template = this.smsTemplates.get(templateId);
    if (!template) throw new AdmissionDeniedError('SMS template is not allowlisted', { code: 'sms_template_not_allowed' });
    this.#assertActive(deviceId);

    const operation = 'phone.send_sms';
    const resources = [`device:${deviceId}`, `contact:${contactId}`, `message-template:${templateId}`];
    const minimumRecordTime = new Date(this.clock()).toISOString();
    const executionArguments = {
      deviceId,
      contact: structuredClone(contact),
      template: structuredClone(template),
      issuedAt: minimumRecordTime,
    };
    const argumentsHash = contentHash(executionArguments);
    const assignment = this.assignments.get(deviceId);
    const packet = await runtime.authority.admit({
      deviceId,
      operation,
      resources,
      argumentsHash,
      evidenceProfileId: 'sms-submission-v1',
    });
    const claim = await runtime.executor.execute({ packet, operation, resources, executionArguments });
    const replay = {
      campaignId: this.campaignId,
      personaId: assignment.personaId,
      personaSeed: assignment.personaSeed,
      tool: 'phone_send_sms',
      input: { deviceId, contactId, templateId },
      actionIndex: packet.payload.actionIndex,
      argumentsHash,
    };
    let observation;
    try {
      observation = await runtime.observer.observeSms({
        device: runtime.device,
        packet,
        claim,
        contact,
        template,
        issuedAt: minimumRecordTime,
        replay,
      });
    } catch (error) {
      observation = observerUnavailable({ packet, deviceId, replay, error });
    }
    return {
      type: 'agentenvelope.mobileToolResult',
      version: 1,
      admitted: true,
      passed: observation.passed,
      campaignId: this.campaignId,
      deviceId,
      operation,
      recordId: packet.record.recordId,
      actionIndex: packet.payload.actionIndex,
      state: observation.state ?? null,
      evidence: observation.evidence,
      finding: observation.finding,
      replay,
    };
  }

  async runFaultFixture({ deviceId, fixtureId, mode }) {
    const runtime = this.devices.get(deviceId);
    if (!runtime) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    if (!this.faultFixtures.get(fixtureId)?.has(mode)) {
      throw new AdmissionDeniedError('fault fixture or mode is not allowlisted', { code: 'fixture_not_allowed' });
    }
    this.#assertActive(deviceId);

    const operation = 'phone.run_fault_fixture';
    const resources = [`device:${deviceId}`, `fixture:${fixtureId}`, `fault-mode:${mode}`];
    const runId = randomUUID();
    const executionArguments = { deviceId, fixtureId, mode, runId };
    const argumentsHash = contentHash(executionArguments);
    const assignment = this.assignments.get(deviceId);
    const packet = await runtime.authority.admit({
      deviceId,
      operation,
      resources,
      argumentsHash,
      evidenceProfileId: 'android-fault-fixture-v1',
    });
    const claim = await runtime.executor.execute({ packet, operation, resources, executionArguments });
    const replay = {
      campaignId: this.campaignId,
      personaId: assignment.personaId,
      personaSeed: assignment.personaSeed,
      tool: 'test_run_fault_fixture',
      input: { deviceId, fixtureId, mode },
      fixtureRunId: runId,
      actionIndex: packet.payload.actionIndex,
      argumentsHash,
    };
    let observation;
    try {
      observation = await runtime.observer.observeFaultFixture({
        device: runtime.device,
        packet,
        claim,
        fixtureId,
        mode,
        runId,
        replay,
      });
    } catch (error) {
      observation = observerUnavailable({ packet, deviceId, replay, error });
    }
    return {
      type: 'agentenvelope.mobileToolResult',
      version: 1,
      admitted: true,
      passed: observation.passed,
      faultDetected: observation.faultDetected,
      campaignId: this.campaignId,
      deviceId,
      operation,
      recordId: packet.record.recordId,
      actionIndex: packet.payload.actionIndex,
      evidence: observation.evidence,
      finding: observation.finding,
      replay,
    };
  }

  #deviceControl(deviceId) {
    const control = this.deviceControl.get(deviceId);
    if (!control) throw new AdmissionDeniedError('device is not assigned to this campaign', { code: 'device_not_assigned' });
    return control;
  }

  #assertActive(deviceId) {
    if (!this.campaignActive) {
      throw new AdmissionDeniedError('campaign is paused or revoked', { code: 'campaign_inactive' });
    }
    const control = this.#deviceControl(deviceId);
    if (control.status === 'revoked') {
      throw new AdmissionDeniedError('device is revoked', { code: 'device_revoked' });
    }
    if (control.status !== 'active') {
      throw new AdmissionDeniedError('device is paused for operator control', { code: 'device_inactive' });
    }
  }
}
