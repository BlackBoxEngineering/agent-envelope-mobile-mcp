import { contentHash, buildMintDelegate, canonicalJSON, hexToBytes, seedAddress } from 'agent-envelope-sdk';

import { ActionAuthority } from './action-authority.js';
import { CapabilityVerifyingExecutor } from './device/capability-executor.js';
import { SimulatedAndroidDevice } from './device/simulated-android.js';
import { MobileMcpGateway } from './gateway.js';
import { InMemoryGovernanceClient } from './governance/in-memory-client.js';
import { IndependentObserver } from './observer.js';

const DOMAIN_SEED = `0x${'11'.repeat(32)}`;
const BOT_KEY = `0x${'22'.repeat(32)}`;
const MINT_MATERIAL = `0x${'33'.repeat(32)}`;
const OBSERVER_KEY = `0x${'44'.repeat(32)}`;
const DELEGATE_NONCE = `0x${'55'.repeat(32)}`;

export function createDemoRuntime({
  device = new SimulatedAndroidDevice({ deviceId: 'device-01' }),
  consumptionStore,
  actionIndexStore,
  evidenceStore,
  observer: configuredObserver,
  destinations = {
    home: 'https://example.test/',
    crash: 'crash://browser',
  },
  routes = {
    'mk-central-to-bletchley-park': {
      origin: { latitudeE6: 52034400, longitudeE6: -774700 },
      destination: { latitudeE6: 51997700, longitudeE6: -740700 },
      travelMode: 'driving',
      startRadiusMeters: 500,
    },
  },
  networks = {
    'wifi-nominal': {
      transport: 'wifi',
      ssid: 'AndroidWifi',
      provisioning: 'existing',
      security: 'open',
      reachabilityHost: '10.0.2.2',
      connectionTimeoutMs: 20_000,
    },
  },
  vpnExits = {
    direct: { mode: 'direct', settleTimeoutMs: 20_000 },
  },
  smsContacts = {
    'emulator-self': { address: '5554', labOnly: true },
  },
  smsTemplates = {
    'routine-check-in': { body: 'AgentEnvelope emulator SMS check.', typingCadenceMs: 80 },
  },
} = {}) {
  const now = Date.now();
  const domainInfo = {
    type: 'agentenvelope.domainInfo',
    version: 1,
    namespace: 'agentenvelope.mobile',
    domainId: 'mobile-testing-demo',
    kind: 'mobile-testing',
  };
  const canonicalDomainInfo = canonicalJSON(domainInfo);
  const domainHash = contentHash(canonicalDomainInfo);
  const issuerAddress = seedAddress(hexToBytes(DOMAIN_SEED));
  const delegateId = `ae-delegate-${contentHash({ issuerAddress, domainHash, nonce: DELEGATE_NONCE }).slice(2, 18)}`;
  const legitimacyBody = {
    type: 'agentenvelope.legitimacyState',
    version: 1,
    legitimacyId: 'ae-legit-mobile-demo-0001',
    ownerUserId: 'demo-owner',
    status: 'legitimate',
    stateVersion: 1,
    scope: { kind: 'delegate', id: delegateId, domainHash },
    policyRef: {
      policyId: 'mobile-campaign-admission-v1',
      policyVersion: 1,
      policyHash: contentHash({ policy: 'mobile-campaign-admission-v1' }),
    },
    assumptions: [],
    evidence: [{ kind: 'manual', label: 'Demo campaign admitted' }],
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
  };
  const legitimacyState = { ...legitimacyBody, stateHash: contentHash(legitimacyBody) };
  const legitimacyRef = {
    legitimacyId: legitimacyState.legitimacyId,
    stateVersion: legitimacyState.stateVersion,
    stateHash: legitimacyState.stateHash,
    policyId: legitimacyState.policyRef.policyId,
    required: true,
  };
  const delegate = buildMintDelegate(hexToBytes(DOMAIN_SEED), {
    domainHash,
    legitimacyRef,
    allowedOperations: ['phone.open_destination', 'phone.capture_state', 'phone.use_map_route', 'phone.connect_network', 'phone.set_vpn', 'phone.send_sms', 'phone.run_fault_fixture'],
    allowedResources: ['device:*', 'destination:*', 'observation-profile:*', 'route:*', 'network:*', 'vpn-exit:*', 'contact:*', 'message-template:*', 'fixture:*', 'fault-mode:*'],
    botPolicy: 'any-signed-bot',
    actionIndexPolicy: { min: 0, max: 1000 },
    maxMints: 1000,
    maxUsesPerAction: 1,
    timeWindow: { notBefore: now - 60 * 60 * 1000, notAfter: now + 60 * 60 * 1000 },
    nonce: DELEGATE_NONCE,
    issuedAt: new Date(now).toISOString(),
  });
  const domain = {
    domainInfo,
    canonicalDomainInfo,
    domainHash,
    domainAddress: issuerAddress,
    domainFingerprint: `ae-domain-${domainHash.slice(2, 18)}`,
    createdAt: new Date(now).toISOString(),
  };
  const governance = new InMemoryGovernanceClient({ legitimacyStates: [legitimacyState] });
  const authority = new ActionAuthority({
    campaignId: 'campaign-demo-1',
    ownerUserId: 'demo-owner',
    delegate,
    domain,
    botKeyHex: BOT_KEY,
    mintMaterialHex: MINT_MATERIAL,
    governance,
    ...(actionIndexStore ? { actionIndexStore } : {}),
  });
  const gateway = new MobileMcpGateway({
    campaignId: 'campaign-demo-1',
    destinations,
    routes,
    networks,
    vpnExits,
    smsContacts,
    smsTemplates,
  });
  const executor = new CapabilityVerifyingExecutor({
    device,
    ...(consumptionStore ? { consumptionStore } : {}),
    isLocallyAdmissible: () => gateway.isDeviceActive(device.deviceId),
  });
  const observer = configuredObserver ?? new IndependentObserver({
      observerId: 'observer-device-01',
      seedHex: OBSERVER_KEY,
      ...(evidenceStore ? { evidenceStore } : {}),
    });
  gateway.registerDevice({ device, executor, authority, observer });
  return { gateway, governance, authority, device, executor, observer, delegate, legitimacyState };
}
