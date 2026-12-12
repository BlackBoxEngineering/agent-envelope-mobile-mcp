import {
  contentHash,
  verifyMintDelegate,
  verifyMintRequest,
  verifyRecord,
} from 'agent-envelope-sdk';

import { AdmissionDeniedError } from '../errors.js';

export class InMemoryGovernanceClient {
  constructor({ legitimacyStates = [] } = {}) {
    this.legitimacyStates = new Map(legitimacyStates.map((state) => [state.legitimacyId, structuredClone(state)]));
    this.mints = new Map();
    this.recordsByAgent = new Map();
    this.activity = [];
    this.witness = { height: 0, tip: '0'.repeat(64) };
  }

  async mint({ delegate, request }) {
    const delegateCheck = verifyMintDelegate(delegate, delegate.issuerAddress);
    if (!delegateCheck.valid) this.#deny(delegateCheck.reason, 'delegate_invalid');

    const requestCheck = verifyMintRequest(request, delegate);
    if (!requestCheck.valid) this.#deny(requestCheck.reason, 'request_invalid');

    this.#checkLegitimacy(delegate, request);
    if (this.mints.has(request.nonce)) this.#deny('mint nonce already used', 'nonce_replayed');

    const receipt = {
      type: 'agentenvelope.mintVerifyReceipt',
      version: 1,
      valid: true,
      delegateId: delegate.delegateId,
      requestId: request.requestId,
      checkedAt: new Date().toISOString(),
      legitimacy: {
        decision: 'allowed',
        status: 'legitimate',
        legitimacyId: request.legitimacyId,
      },
    };
    this.mints.set(request.nonce, { delegateId: delegate.delegateId, requestId: request.requestId, request });
    this.activity.push({ eventType: 'mint.completed', delegateId: delegate.delegateId, requestId: request.requestId });
    return receipt;
  }

  async registerDelegated({ record, request, delegateId }) {
    const mint = this.mints.get(request.nonce);
    if (!mint || mint.delegateId !== delegateId || mint.requestId !== request.requestId) {
      this.#deny('matching hosted mint is required', 'mint_not_found');
    }
    if (record.agentId !== request.agentId) this.#deny('record agentId does not match request', 'record_mismatch');
    if (record.actionEnvelope?.operation !== request.operation) this.#deny('record operation does not match request', 'record_mismatch');
    if (record.actionEnvelope?.actionIndex !== request.actionIndex) this.#deny('record action index does not match request', 'record_mismatch');
    if (this.recordsByAgent.has(record.agentId)) this.#deny('agent record already exists', 'record_exists');

    this.recordsByAgent.set(record.agentId, structuredClone(record));
    this.activity.push({ eventType: 'record.registered', recordId: record.recordId, agentId: record.agentId });
    return { type: 'agentenvelope.registerResponse', version: 1, recordId: record.recordId, agentId: record.agentId };
  }

  async verifyAction({ agentId, actionIndex, payload, signature, expectedActionEnvelopeHash }) {
    const record = this.recordsByAgent.get(agentId);
    if (!record) this.#deny('hosted public action record not found', 'record_not_found');
    const report = verifyRecord(record, { payload, signature, actionIndex, expectedActionEnvelopeHash });
    this.activity.push({ eventType: 'sovereign.verify', recordId: record.recordId, valid: report.valid });
    this.#appendWitness(report);
    return { ...report, envelope: record.actionEnvelope };
  }

  getWitnessStatus() {
    return structuredClone(this.witness);
  }

  getRecord(agentId) {
    const record = this.recordsByAgent.get(agentId);
    return record ? structuredClone(record) : null;
  }

  patchLegitimacy(legitimacyId, patch) {
    const current = this.legitimacyStates.get(legitimacyId);
    if (!current) throw new Error('legitimacy state not found');
    const { stateHash: _oldHash, ...currentBody } = current;
    const body = {
      ...currentBody,
      ...patch,
      stateVersion: current.stateVersion + 1,
      updatedAt: new Date().toISOString(),
    };
    const updated = { ...body, stateHash: contentHash(body) };
    this.legitimacyStates.set(legitimacyId, updated);
    this.activity.push({ eventType: 'legitimacy.state.updated', legitimacyId, status: updated.status });
    return structuredClone(updated);
  }

  #checkLegitimacy(delegate, request) {
    const ref = delegate.legitimacyRef;
    if (!ref?.required) return;
    if (request.legitimacyId !== ref.legitimacyId) this.#deny('required legitimacy id mismatch', 'legitimacy_mismatch');
    const state = this.legitimacyStates.get(ref.legitimacyId);
    if (!state) this.#deny('legitimacy state not found', 'legitimacy_not_found');
    if (state.scope?.kind !== 'delegate' || state.scope.id !== delegate.delegateId) {
      this.#deny('legitimacy scope mismatch', 'legitimacy_scope_mismatch');
    }
    if (state.scope.domainHash && state.scope.domainHash !== delegate.domainHash) {
      this.#deny('legitimacy domain mismatch', 'legitimacy_scope_mismatch');
    }
    if (ref.stateVersion !== undefined && ref.stateVersion !== state.stateVersion) {
      this.#deny('legitimacy state version mismatch', 'legitimacy_stale');
    }
    if (ref.stateHash && ref.stateHash.toLowerCase() !== state.stateHash.toLowerCase()) {
      this.#deny('legitimacy state hash mismatch', 'legitimacy_stale');
    }
    if (state.expiresAt && Date.parse(state.expiresAt) <= Date.now()) {
      this.#deny('legitimacy state expired', 'legitimacy_expired');
    }
    if (state.status !== 'legitimate') this.#deny(`legitimacy is ${state.status}`, 'legitimacy_inactive');
  }

  #appendWitness(report) {
    const verifierSafeReport = JSON.parse(JSON.stringify(report));
    const next = {
      height: this.witness.height + 1,
      previousTip: this.witness.tip,
      reportHash: contentHash(verifierSafeReport),
    };
    this.witness = { height: next.height, tip: contentHash(next).slice(2), reportHash: next.reportHash };
  }

  #deny(message, code) {
    this.activity.push({ eventType: 'admission.denied', code, message });
    throw new AdmissionDeniedError(message, { code });
  }
}
