import { contentHash, verifyRecord } from 'agent-envelope-sdk';

import { ExecutionDeniedError } from '../errors.js';
import { InMemoryConsumptionStore } from './consumption-store.js';

function sameResources(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((item, index) => item === expected[index]);
}

export class CapabilityVerifyingExecutor {
  constructor({ device, isLocallyAdmissible = () => true, consumptionStore = new InMemoryConsumptionStore() }) {
    this.device = device;
    this.isLocallyAdmissible = isLocallyAdmissible;
    this.consumptionStore = consumptionStore;
  }

  async execute({ packet, operation, resources, executionArguments }) {
    const report = verifyRecord(packet.record, {
      payload: packet.payload,
      signature: packet.signature,
      actionIndex: packet.payload.actionIndex,
      expectedActionEnvelopeHash: packet.record.actionEnvelopeHash,
    });
    if (!report.valid) this.#deny(report.reason || 'capability verification failed', 'capability_invalid', report);
    if (!this.isLocallyAdmissible()) this.#deny('campaign is paused or revoked', 'campaign_inactive');
    if (packet.payload.deviceId !== this.device.deviceId) this.#deny('capability is bound to another device', 'device_mismatch');
    if (packet.payload.operation !== operation || packet.record.actionEnvelope.operation !== operation) {
      this.#deny('operation does not match capability', 'operation_mismatch');
    }
    if (!sameResources(packet.payload.resources, resources) || !sameResources(packet.record.actionEnvelope.resources, resources)) {
      this.#deny('resources do not match capability', 'resource_mismatch');
    }
    if (contentHash(executionArguments) !== packet.payload.argumentsHash) {
      this.#deny('execution arguments changed after admission', 'arguments_mismatch');
    }
    const consumptionKey = `${packet.record.recordId}:${packet.payload.executionNonce}`;
    if (!(await this.consumptionStore.consume(consumptionKey))) {
      this.#deny('capability has already been consumed', 'capability_replayed');
    }
    return this.device.execute(operation, executionArguments);
  }

  #deny(message, code, details) {
    throw new ExecutionDeniedError(message, { code, details });
  }
}
