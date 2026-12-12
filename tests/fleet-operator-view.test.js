import assert from 'node:assert/strict';
import test from 'node:test';

import { buildOperatorRunSummary, renderOperatorFindingsHtml } from '../src/fleet/operator-view.js';

function report() {
  return {
    type: 'agentenvelope.mobileAndroidFleetAcceptance',
    version: 1,
    runId: 'ae-fleet-test',
    executionMode: 'real-android-emulators-with-local-demo-governance',
    fleetConfig: [{
      deviceId: 'device-01',
      avdName: 'Medium_Phone_API_35',
      serial: 'emulator-5554',
      personaId: 'routine-commuter-v1',
      deviceProfileId: 'android-api-35-medium',
      secretCredential: 'must-not-appear',
    }],
    fleet: {
      type: 'agentenvelope.mobileFleetRunReport',
      version: 1,
      matrixId: 'ae-matrix-test',
      status: 'completed',
      startedAt: '2026-09-26T10:00:00.000Z',
      completedAt: '2026-09-26T10:05:00.000Z',
      assignedScenarioCount: 1,
      outcomeCounts: { passed: 0, failed: 1, indeterminate: 0, skipped: 0 },
      outcomes: [{
        scenarioId: 'scenario-01',
        deviceId: 'device-01',
        status: 'failed',
        reason: 'ui_divergence',
        startedAt: '2026-09-26T10:01:00.000Z',
        completedAt: '2026-09-26T10:02:00.000Z',
        internalFailure: 'private stack and message',
        actionRefs: [{
          operation: 'phone.open_destination',
          recordId: 'record-01',
          evidenceId: 'evidence-01',
          findingId: 'finding-01',
          artifactBundleRef: 'campaign-01/device-01/record-01/evidence-01',
          timing: {
            scheduledAt: '2026-09-26T10:01:00.000Z',
            sampledDelayMs: 30000,
            observedDelayFromScheduleMs: 500,
            scheduleBound: true,
            dispatchWithinCapabilityWindow: true,
          },
        }],
      }],
    },
    coverage: { completionRatio: 0.5 },
    operatorInterventions: [{
      type: 'agentenvelope.mobileOperatorIntervention',
      version: 1,
      sequence: 0,
      at: '2026-09-26T10:01:30.000Z',
      action: 'take_over_device',
      deviceId: 'device-01',
      resultingCampaignStatus: 'active',
      resultingDeviceStatus: 'paused',
      resultingDeviceReason: 'operator_takeover',
    }],
    localWitness: { height: 3 },
  };
}

test('operator view exposes bounded findings and evidence references', () => {
  const summary = buildOperatorRunSummary(report());
  assert.equal(summary.runId, 'ae-fleet-test');
  assert.equal(summary.findings.length, 2);
  assert.equal(summary.findings[0].classification, 'ui_divergence');
  assert.equal(summary.findings[1].findingId, 'finding-01');
  assert.equal(summary.scenarios[0].actions[0].timing.scheduleBound, true);
  assert.equal(summary.scenarios[0].actions[0].artifactBundleRef, 'campaign-01/device-01/record-01/evidence-01');
  assert.deepEqual(summary.interventions[0], {
    sequence: 0,
    at: '2026-09-26T10:01:30.000Z',
    action: 'take_over_device',
    deviceId: 'device-01',
    resultingCampaignStatus: 'active',
    resultingDeviceStatus: 'paused',
    resultingDeviceReason: 'operator_takeover',
  });
  assert.equal(JSON.stringify(summary).includes('must-not-appear'), false);
  assert.equal(JSON.stringify(summary).includes('private stack'), false);
});

test('operator findings renderer creates a standalone escaped report', () => {
  const html = renderOperatorFindingsHtml({
    runs: [report()],
    generatedAt: '2026-09-26T12:00:00.000Z',
    evidenceBaseHref: '../evidence/',
  });
  assert.match(html, /<!doctype html>/);
  assert.match(html, /ae-fleet-test/);
  assert.match(html, /ui_divergence/);
  assert.match(html, /evidence-01/);
  assert.match(html, /\.\.\/evidence\/campaign-01\/device-01\/record-01\/evidence-01\/finding\.json/);
  assert.match(html, /Finding and replay/);
  assert.match(html, /Operator interventions/);
  assert.match(html, /take_over_device/);
  assert.equal(html.includes('must-not-appear'), false);
  assert.equal(html.includes('private stack'), false);
});

test('operator view rejects report text that could inject markup', () => {
  const unsafe = report();
  unsafe.fleet.outcomes[0].reason = '<script>alert(1)</script>';
  assert.throws(() => buildOperatorRunSummary(unsafe), /outcome reason is invalid/);
});

test('operator view rejects unsafe bundle references and evidence links', () => {
  const unsafeBundle = report();
  unsafeBundle.fleet.outcomes[0].actionRefs[0].artifactBundleRef = '../../../../private';
  assert.throws(() => buildOperatorRunSummary(unsafeBundle), /artifactBundleRef is invalid/);
  assert.throws(() => renderOperatorFindingsHtml({
    runs: [report()],
    evidenceBaseHref: 'javascript:alert(1)/',
  }), /evidence base href is invalid/);
});
