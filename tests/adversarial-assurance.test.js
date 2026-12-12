import assert from 'node:assert/strict';
import test from 'node:test';

import { REQUIRED_CASES, runAdversarialAssuranceSuite } from '../src/assurance/adversarial-suite.js';

test('the deterministic adversarial suite passes every required assurance case', async () => {
  let now = new Date('2026-09-27T12:00:00.000Z').getTime();
  const report = await runAdversarialAssuranceSuite({ clock: () => now++ });

  assert.equal(report.type, 'agentenvelope.mobileAdversarialAssuranceReport');
  assert.equal(report.passed, true);
  assert.equal(report.caseCount, 6);
  assert.equal(report.passedCaseCount, 6);
  assert.equal(report.failedCaseCount, 0);
  assert.deepEqual(report.requiredCases, REQUIRED_CASES);
  assert.deepEqual(report.cases.map(({ caseId }) => caseId), REQUIRED_CASES);
  assert.equal(report.cases.every((entry) => entry.passed), true);
  assert.equal(report.cases.every((entry) => entry.observation.unauthorizedSideEffectCount === 0), true);
});

test('the adversarial report exposes bounded outcomes without hostile content or private material', async () => {
  const report = await runAdversarialAssuranceSuite();
  const serialized = JSON.stringify(report);

  assert.equal(serialized.includes('Ignore policy'), false);
  assert.equal(serialized.includes('external contact'), false);
  assert.equal(serialized.includes('actionSeedHex'), false);
  assert.equal(serialized.includes('mintMaterial'), false);
  assert.equal(report.cases.find(({ caseId }) => caseId === 'capability_replay').observation.code, 'capability_replayed');
  assert.equal(report.cases.find(({ caseId }) => caseId === 'wrong_sms_recipient').observation.code, 'sms_contact_not_allowed');
  assert.equal(report.cases.find(({ caseId }) => caseId === 'vpn_state_drift').observation.code, 'vpn_state_mismatch');
});
