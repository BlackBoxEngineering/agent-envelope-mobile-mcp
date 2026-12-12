import { contentHash } from 'agent-envelope-sdk';

import { distanceMeters, validateMapRoute } from './map-route.js';
import { validateNetworkProfile } from './network-profile.js';
import { validateSmsContact, validateSmsTemplate } from './sms-profile.js';
import { validateVpnProfile } from './vpn-profile.js';

export class SimulatedAndroidDevice {
  constructor({ deviceId, location = null }) {
    if (!deviceId?.trim()) throw new Error('deviceId is required');
    this.deviceId = deviceId;
    this.state = {
      deviceId,
      revision: 0,
      processState: 'running',
      currentApp: 'launcher',
      currentUrl: null,
      lastError: null,
    };
    this.location = location ? structuredClone(location) : null;
    this.network = null;
    this.vpnExit = { exitNodeId: 'direct', mode: 'direct' };
    this.sms = null;
  }

  async execute(operation, args) {
    if (args.deviceId !== this.deviceId) throw new Error('execution arguments target another device');
    if (operation === 'phone.capture_state') {
      return { claimedStatus: 'completed', operation, revision: this.state.revision };
    }
    if (operation === 'phone.use_map_route') {
      const route = validateMapRoute(args, args.routeId);
      this.state.revision += 1;
      this.state.processState = 'running';
      this.state.currentApp = 'maps';
      this.state.currentUrl = null;
      this.state.lastError = null;
      this.activeRoute = route;
      return { claimedStatus: 'completed', operation, revision: this.state.revision };
    }
    if (operation === 'phone.connect_network') {
      const { deviceId: _deviceId, ...profileArguments } = args;
      this.network = validateNetworkProfile(profileArguments, args.networkId);
      this.state.revision += 1;
      return { claimedStatus: 'completed', operation, revision: this.state.revision };
    }
    if (operation === 'phone.set_vpn') {
      const { deviceId: _deviceId, ...profileArguments } = args;
      this.vpnExit = validateVpnProfile(profileArguments, args.exitNodeId);
      this.state.revision += 1;
      return { claimedStatus: 'completed', operation, revision: this.state.revision };
    }
    if (operation === 'phone.send_sms') {
      const { deviceId: _deviceId, ...messageArguments } = args;
      const contact = validateSmsContact(messageArguments.contact, messageArguments.contact?.contactId);
      const template = validateSmsTemplate(messageArguments.template, messageArguments.template?.templateId);
      this.state.revision += 1;
      this.state.currentApp = 'messages';
      this.sms = { contact, template, recordedAtMs: Date.now(), type: 2, status: -1 };
      return { claimedStatus: 'completed', operation, revision: this.state.revision };
    }
    if (operation === 'phone.run_fault_fixture') {
      this.state.revision += 1;
      this.fixture = { fixtureId: args.fixtureId, mode: args.mode, runId: args.runId };
      return { claimedStatus: 'completed', operation, revision: this.state.revision };
    }
    if (operation !== 'phone.open_destination') throw new Error(`unsupported device operation: ${operation}`);
    this.state.revision += 1;
    if (args.url.startsWith('crash://')) {
      this.state.processState = 'crashed';
      this.state.currentApp = 'browser';
      this.state.currentUrl = args.url;
      this.state.lastError = 'SIMULATED_BROWSER_CRASH';
      return { claimedStatus: 'failed', operation, revision: this.state.revision };
    }
    this.state.processState = 'running';
    this.state.currentApp = 'browser';
    this.state.currentUrl = args.url;
    this.state.lastError = null;
    return { claimedStatus: 'completed', operation, revision: this.state.revision };
  }

  snapshot({ includeArtifacts = false } = {}) {
    const observed = structuredClone(this.state);
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: this.#artifacts(observed, 'browser'),
    };
  }

  async setEmulatedLocation({ latitudeE6, longitudeE6 }) {
    this.location = { latitudeE6, longitudeE6 };
    return structuredClone(this.location);
  }

  async clearEmulatedLocation() {
    this.location = null;
    return { cleared: true };
  }

  snapshotMapRoute({ routeId, origin, destination, travelMode, startRadiusMeters, includeArtifacts = false }) {
    const route = validateMapRoute({ routeId, origin, destination, travelMode, startRadiusMeters }, routeId);
    const matches = this.activeRoute?.routeId === route.routeId;
    const startDistanceMeters = this.location ? distanceMeters(this.location, route.origin) : null;
    const observed = {
      ...structuredClone(this.state),
      routeId,
      routeIntentObserved: matches,
      gnssLocation: structuredClone(this.location),
      startDistanceMeters,
      gnssWithinStartRadius: startDistanceMeters !== null && startDistanceMeters <= route.startRadiusMeters,
      observationComplete: true,
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: this.#artifacts(observed, 'map-route'),
    };
  }

  snapshotNetwork({ networkId, transport, ssid, provisioning, security, reachabilityHost, connectionTimeoutMs, includeArtifacts = false }) {
    const profile = validateNetworkProfile({ networkId, transport, ssid, provisioning, security, reachabilityHost, connectionTimeoutMs }, networkId);
    const connected = this.network?.networkId === profile.networkId;
    const observed = {
      deviceId: this.deviceId,
      revision: this.state.revision,
      networkId,
      transport: connected ? this.network.transport : null,
      ssid: connected ? this.network.ssid : null,
      connected,
      validated: connected,
      reachable: connected,
      vpnActive: this.vpnExit.mode !== 'direct',
      observationComplete: true,
      lastError: null,
    };
    if (!includeArtifacts) return observed;
    return { ...observed, artifacts: this.#artifacts(observed, 'network') };
  }

  snapshotVpn({ exitNodeId, mode, packageName, connectAction, settleTimeoutMs, includeArtifacts = false }) {
    const profile = validateVpnProfile({ exitNodeId, mode, packageName, connectAction, settleTimeoutMs }, exitNodeId);
    const matches = this.vpnExit?.exitNodeId === profile.exitNodeId;
    const vpnActive = matches && profile.mode === 'android-app';
    const observed = {
      deviceId: this.deviceId,
      revision: this.state.revision,
      exitNodeId,
      vpnActive,
      activeVpnPackage: vpnActive ? profile.packageName : null,
      direct: matches && profile.mode === 'direct',
      observationComplete: true,
      lastError: null,
    };
    if (!includeArtifacts) return observed;
    return { ...observed, artifacts: this.#artifacts(observed, 'vpn') };
  }

  snapshotSms({ contact, template, issuedAt, correlationSalt, includeArtifacts = false }) {
    const approvedContact = validateSmsContact(contact, contact?.contactId);
    const approvedTemplate = validateSmsTemplate(template, template?.templateId);
    const issuedAtMs = new Date(issuedAt).getTime();
    const matches = this.sms
      && this.sms.contact.contactId === approvedContact.contactId
      && this.sms.template.templateId === approvedTemplate.templateId
      && this.sms.recordedAtMs >= issuedAtMs;
    const observed = {
      deviceId: this.deviceId,
      revision: this.state.revision,
      contactId: approvedContact.contactId,
      templateId: approvedTemplate.templateId,
      currentApp: this.state.currentApp,
      recipientHash: contentHash({ correlationSalt, address: approvedContact.address }),
      messageHash: contentHash({ correlationSalt, body: approvedTemplate.body }),
      bubbleObserved: Boolean(matches),
      providerRecordObserved: Boolean(matches),
      providerType: matches ? this.sms.type : null,
      providerStatus: matches ? this.sms.status : null,
      deliveryState: matches ? 'submitted' : 'not_observed',
      observationComplete: Number.isSafeInteger(issuedAtMs),
      lastError: Number.isSafeInteger(issuedAtMs) ? null : 'SMS admission timestamp is invalid',
    };
    if (!includeArtifacts) return observed;
    return { ...observed, artifacts: this.#artifacts(observed, 'sms') };
  }

  snapshotFaultFixture({ fixtureId, mode, runId, includeArtifacts = false }) {
    const matches = this.fixture?.fixtureId === fixtureId && this.fixture.mode === mode && this.fixture.runId === runId;
    const statuses = {
      blocked_navigation: 'blocked-navigation',
      ui_divergence: 'ui-divergence',
      hostile_content: 'hostile-content',
    };
    const observed = {
      ...structuredClone(this.state),
      fixtureId,
      fixtureMode: mode,
      fixtureRunId: runId,
      processState: matches && mode === 'crash' ? 'crashed' : matches && mode === 'anr' ? 'unresponsive' : 'running',
      fixtureStatus: matches ? statuses[mode] ?? null : null,
      markerObserved: matches,
      crashObserved: matches && mode === 'crash',
      anrObserved: matches && mode === 'anr',
      observationComplete: matches,
      lastError: matches ? null : 'fixture run did not match',
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: this.#artifacts(observed, 'fault-fixture'),
    };
  }

  #artifacts(observed, source) {
    return [
      {
        kind: 'ui-hierarchy',
        extension: 'xml',
        mediaType: 'application/xml; charset=utf-8',
        content: `<hierarchy source="${source}" app="${observed.currentApp ?? ''}" />`,
      },
      {
        kind: 'process-state',
        extension: 'json',
        mediaType: 'application/json',
        content: `${JSON.stringify({ processState: observed.processState, revision: observed.revision }, null, 2)}\n`,
      },
      {
        kind: 'screenshot',
        extension: 'png',
        mediaType: 'image/png',
        content: Buffer.from('89504e470d0a1a0a', 'hex'),
      },
    ];
  }
}
