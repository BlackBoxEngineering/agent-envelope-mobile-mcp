import { randomBytes, randomUUID } from 'node:crypto';

import {
  buildMintRequest,
  canonicalJSON,
  contentHash,
  hexToBytes,
  mintActionCapability,
  signAction,
  verifyAction,
  verifyMintRequest,
} from 'agent-envelope-sdk';

import { AdmissionDeniedError } from './errors.js';
import { InMemoryActionIndexStore } from './governance/action-index-store.js';

const HEX_32 = /^(?:0x)?[a-fA-F0-9]{64}$/;

function secretBytes(value, label) {
  if (typeof value !== 'string' || !HEX_32.test(value)) throw new Error(`${label} must be a 32-byte hex value`);
  return hexToBytes(value.startsWith('0x') ? value : `0x${value}`);
}

function actionEnvelopeFromRequest(domain, request) {
  return {
    type: 'agentenvelope.actionEnvelope',
    version: 1,
    agentId: request.agentId,
    domain: {
      domainId: domain.domainInfo?.domainId ?? domain.domainId,
      domainHash: domain.domainHash,
    },
    actionIndex: request.actionIndex,
    operation: request.operation,
    resources: request.resources,
    timeWindow: request.timeWindow,
    decayPolicy: { mode: 'BOTH' },
    limits: { maxUses: request.maxUses, enforcement: 'external' },
  };
}

function publicRecord({ ownerUserId, domain, capability, actionEnvelope }) {
  const canonicalActionEnvelope = canonicalJSON(actionEnvelope);
  const actionEnvelopeHash = contentHash(canonicalActionEnvelope);
  return {
    type: 'agentenvelope.publicActionRecord',
    version: 1,
    recordId: `ae-action-${contentHash({ ownerUserId, agentAddress: capability.agentAddress, actionEnvelopeHash }).slice(2, 22)}`,
    ownerUserId,
    custodyMode: 'remote-mint-delegate',
    verifierProfile: 'domain-action-envelope',
    status: 'active',
    createdAt: new Date().toISOString(),
    agentId: actionEnvelope.agentId,
    agentAddress: capability.agentAddress,
    domain,
    actionEnvelope,
    canonicalActionEnvelope,
    actionEnvelopeHash,
    expiry: actionEnvelope.timeWindow.notAfter ? new Date(actionEnvelope.timeWindow.notAfter).toISOString() : null,
  };
}

function actionTimeWindow({ schedule, now, delegate }) {
  const delegateNotBefore = delegate.timeWindow.notBefore;
  const delegateNotAfter = delegate.timeWindow.notAfter;
  if (!schedule) {
    return {
      notBefore: Math.max(now, delegateNotBefore ?? now),
      notAfter: Math.min(now + 60_000, delegateNotAfter ?? now + 60_000),
    };
  }
  const scheduledAt = new Date(schedule.scheduledAt).getTime();
  if (!Number.isSafeInteger(scheduledAt)) {
    throw new AdmissionDeniedError('persona schedule time is invalid', { code: 'schedule_invalid' });
  }
  if (!Number.isSafeInteger(schedule.maxStartLatenessMs) || schedule.maxStartLatenessMs < 1) {
    throw new AdmissionDeniedError('persona schedule lateness is invalid', { code: 'schedule_invalid' });
  }
  if (scheduledAt > now) {
    throw new AdmissionDeniedError('persona action is earlier than its sampled schedule', { code: 'scheduled_action_early' });
  }
  const scheduleExpiry = scheduledAt + schedule.maxStartLatenessMs;
  if (!Number.isSafeInteger(scheduleExpiry) || now > scheduleExpiry) {
    throw new AdmissionDeniedError('persona action is later than its permitted schedule window', { code: 'scheduled_action_late' });
  }
  if (delegateNotBefore !== null && scheduledAt < delegateNotBefore) {
    throw new AdmissionDeniedError('persona schedule starts before delegate authority', { code: 'schedule_outside_delegate' });
  }
  const notAfter = Math.min(scheduleExpiry, now + 60_000, delegateNotAfter ?? scheduleExpiry);
  if (notAfter <= scheduledAt) {
    throw new AdmissionDeniedError('persona schedule has no admissible execution window', { code: 'schedule_outside_delegate' });
  }
  return { notBefore: scheduledAt, notAfter };
}

export class ActionAuthority {
  #botKey;
  #mintMaterial;

  constructor({ campaignId, ownerUserId, delegate, domain, botKeyHex, mintMaterialHex, governance, actionIndexStore = new InMemoryActionIndexStore(), clock = () => Date.now(), nonce = () => `0x${randomBytes(32).toString('hex')}` }) {
    if (!campaignId?.trim()) throw new Error('campaignId is required');
    if (!ownerUserId?.trim()) throw new Error('ownerUserId is required');
    if (!delegate?.delegateId) throw new Error('delegate is required');
    if (!Number.isSafeInteger(delegate.actionIndexPolicy?.min) || delegate.actionIndexPolicy.min < 0) {
      throw new Error('delegate action index minimum is invalid');
    }
    if (!Number.isSafeInteger(delegate.actionIndexPolicy?.max) || delegate.actionIndexPolicy.max < delegate.actionIndexPolicy.min) {
      throw new Error('delegate action index maximum is invalid');
    }
    if (!domain?.domainHash || !(domain.domainInfo?.domainId ?? domain.domainId)) throw new Error('domain summary is required');
    if (!governance) throw new Error('governance client is required');
    if (typeof actionIndexStore?.reserve !== 'function') throw new Error('action index store is required');

    this.campaignId = campaignId;
    this.ownerUserId = ownerUserId;
    this.delegate = structuredClone(delegate);
    this.domain = structuredClone(domain);
    this.governance = governance;
    this.actionIndexStore = actionIndexStore;
    this.clock = clock;
    this.nonce = nonce;
    this.#botKey = secretBytes(botKeyHex, 'botKeyHex');
    this.#mintMaterial = secretBytes(mintMaterialHex, 'mintMaterialHex');
  }

  async admit({ deviceId, operation, resources, argumentsHash, evidenceProfileId, schedule = null }) {
    const now = this.clock();
    const timeWindow = actionTimeWindow({ schedule, now, delegate: this.delegate });
    const actionIndex = await this.actionIndexStore.reserve({
      delegateId: this.delegate.delegateId,
      min: this.delegate.actionIndexPolicy.min,
      max: this.delegate.actionIndexPolicy.max,
    });
    if (actionIndex === null) {
      throw new AdmissionDeniedError('delegate action index range exhausted', { code: 'action_index_exhausted' });
    }

    if (timeWindow.notAfter <= now) throw new AdmissionDeniedError('delegate is expired', { code: 'delegate_expired' });
    const agentId = `mobile:${deviceId}:${actionIndex}`;
    const botKey = Uint8Array.from(this.#botKey);
    let request;
    try {
      request = buildMintRequest(botKey, this.delegate, {
        agentId,
        operation,
        resources,
        actionIndex,
        maxUses: 1,
        timeWindow,
        nonce: this.nonce(),
        requestedAt: new Date(now).toISOString(),
        ...(this.delegate.legitimacyRef?.legitimacyId
          ? { legitimacyId: this.delegate.legitimacyRef.legitimacyId }
          : {}),
      });
    } finally {
      botKey.fill(0);
    }
    const requestCheck = verifyMintRequest(request, this.delegate);
    if (!requestCheck.valid) {
      throw new AdmissionDeniedError(requestCheck.reason || 'local mint request verification failed', {
        code: 'request_invalid',
        details: requestCheck,
      });
    }

    const receipt = await this.governance.mint({ delegate: this.delegate, request });
    if (receipt?.valid !== true) {
      throw new AdmissionDeniedError(receipt?.reason || 'hosted mint denied the action', {
        code: 'hosted_mint_denied',
        details: receipt,
      });
    }

    const mintMaterial = Uint8Array.from(this.#mintMaterial);
    let capability;
    try {
      capability = mintActionCapability(mintMaterial, this.delegate, request);
    } finally {
      mintMaterial.fill(0);
    }
    try {
      const actionEnvelope = actionEnvelopeFromRequest(this.domain, request);
      const record = publicRecord({ ownerUserId: this.ownerUserId, domain: this.domain, capability, actionEnvelope });
      if (receipt.agentAddress && receipt.agentAddress.toLowerCase() !== capability.agentAddress.toLowerCase()) {
        throw new AdmissionDeniedError('hosted receipt agent address mismatch', { code: 'receipt_mismatch' });
      }
      if (receipt.actionEnvelopeHash && receipt.actionEnvelopeHash.toLowerCase() !== record.actionEnvelopeHash.toLowerCase()) {
        throw new AdmissionDeniedError('hosted receipt envelope hash mismatch', { code: 'receipt_mismatch' });
      }

      const payload = {
        type: 'agentenvelope.mobileActionAdmission',
        version: 1,
        campaignId: this.campaignId,
        deviceId,
        operation,
        resources,
        argumentsHash,
        evidenceProfileId,
        actionIndex,
        requestId: request.requestId,
        recordId: record.recordId,
        actionEnvelopeHash: record.actionEnvelopeHash,
        executionNonce: randomUUID(),
        issuedAt: new Date(now).toISOString(),
      };
      const actionSeed = hexToBytes(`0x${capability.actionSeedHex}`);
      let signature;
      try {
        signature = signAction(actionSeed, payload);
      } finally {
        actionSeed.fill(0);
      }
      const signatureCheck = verifyAction({
        message: payload,
        signature,
        expectedAddress: capability.agentAddress,
      });
      if (!signatureCheck.valid) {
        throw new AdmissionDeniedError(signatureCheck.reason || 'local action signature verification failed', {
          code: 'signature_invalid',
          details: signatureCheck,
        });
      }

      const registration = await this.governance.registerDelegated({
        record,
        request,
        delegateId: this.delegate.delegateId,
      });
      const report = await this.governance.verifyAction({
        agentId: record.agentId,
        actionIndex,
        payload,
        signature,
        expectedActionEnvelopeHash: record.actionEnvelopeHash,
      });
      if (report?.valid !== true) {
        throw new AdmissionDeniedError(report?.reason || 'hosted verification denied the action', {
          code: 'hosted_verification_denied',
          details: report,
        });
      }

      return { record, payload, signature, receipt, registration, report };
    } finally {
      capability.actionSeedHex = '';
    }
  }
}
