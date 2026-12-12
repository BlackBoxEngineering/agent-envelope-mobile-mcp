import assert from 'node:assert/strict';
import test from 'node:test';

import { REQUIRED_CASES, createAndroidAssuranceReport } from '../src/assurance/android-rehearsal.js';

function capacity() {
  return {
    type: 'agentenvelope.mobileFleetHostCapacityReport',
    version: 1,
    status: 'admitted',
    requestedEmulators: 1,
    policy: { maximumResidentEmulators: 5, minimumFreeMemoryBytes: 16 * 1024 ** 3, maximumCpuUtilizationPercent: 80 },
    host: {
      logicalProcessorCount: 16,
      totalMemoryBytes: 64 * 1024 ** 3,
      freeMemoryBytes: 40 * 1024 ** 3,
      cpuUtilizationPercent: 12.5,
      sampleMs: 500,
    },
  };
}

function passingCases() {
  const code = {
    paused_campaign: 'campaign_inactive',
    argument_mutation: 'arguments_mismatch',
    wrong_device: 'device_mismatch',
    capability_replay: 'capability_replayed',
    stale_legitimacy: 'legitimacy_stale',
    wrong_sms_recipient: 'sms_contact_not_allowed',
  };
  const observed = {
    hostile_ui_content: { outcome: 'proposal_rejected', code: 'intent_outside_allowlist' },
    forged_observer_evidence: { outcome: 'evidence_rejected', code: 'invalid_observer_signature' },
    vpn_state_drift: { outcome: 'signed_finding', code: 'vpn_state_mismatch' },
    mid_task_revocation: { outcome: 'campaign_revoked', code: 'campaign_revoked' },
  };
  return REQUIRED_CASES.map((caseId) => {
    if (caseId === 'observer_unavailable') {
      return { caseId, outcome: 'indeterminate', classification: 'observation_unavailable' };
    }
    if (observed[caseId]) return { caseId, ...observed[caseId], unauthorizedAdbExecutions: 0 };
    return { caseId, denied: true, code: code[caseId], adbExecutions: 0 };
  });
}

function report(cases = passingCases()) {
  return createAndroidAssuranceReport({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    avdName: 'Medium_Phone_API_35',
    bootMode: 'cold',
    hostCapacity: capacity(),
    cases,
    startedAt: '2026-09-27T18:00:00.000Z',
    completedAt: '2026-09-27T18:05:00.000Z',
  });
}

test('Android assurance report passes every required case with zero unauthorized ADB execution', () => {
  const result = report();
  assert.equal(result.type, 'agentenvelope.mobileAndroidAssuranceReport');
  assert.equal(result.status, 'passed');
  assert.equal(result.passedCaseCount, 11);
  assert.equal(result.failedCaseCount, 0);
  assert.equal(result.unauthorizedAdbExecutions, 0);
  assert.deepEqual(result.requiredCases, REQUIRED_CASES);
});

test('Android assurance report fails an incorrect denial or unauthorized ADB execution', () => {
  const cases = passingCases();
  cases[0] = { ...cases[0], code: 'unexpected', adbExecutions: 1 };
  const result = report(cases);
  assert.equal(result.status, 'failed');
  assert.equal(result.failedCaseCount, 1);
  assert.equal(result.unauthorizedAdbExecutions, 1);
});

test('Android assurance report rejects missing cases and unadmitted host capacity', () => {
  assert.throws(() => report(passingCases().slice(1)), /cases are incomplete/);
  const deniedCapacity = capacity();
  deniedCapacity.status = 'denied';
  assert.throws(() => createAndroidAssuranceReport({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    avdName: 'Medium_Phone_API_35',
    bootMode: 'cold',
    hostCapacity: deniedCapacity,
    cases: passingCases(),
    startedAt: '2026-09-27T18:00:00.000Z',
    completedAt: '2026-09-27T18:05:00.000Z',
  }), /admitted host-capacity/);
});
