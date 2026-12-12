import assert from 'node:assert/strict';
import test from 'node:test';

import { createFleetOperatorConsole } from '../src/fleet/operator-console.js';

function dispatcherFixture() {
  const calls = [];
  const state = {
    campaignStatus: 'active',
    running: true,
    devices: [{ deviceId: 'device-01', status: 'active', reason: null, activeScenarioId: 'scenario-01' }],
  };
  return {
    calls,
    getStatus() { return structuredClone(state); },
    pauseCampaign() { calls.push(['pause_campaign']); state.campaignStatus = 'paused'; },
    resumeCampaign() { calls.push(['resume_campaign']); state.campaignStatus = 'active'; },
    revokeCampaign() { calls.push(['revoke_campaign']); state.campaignStatus = 'revoked'; },
    pauseDevice(deviceId) { calls.push(['pause_device', deviceId]); state.devices[0].status = 'paused'; },
    resumeDevice(deviceId) { calls.push(['resume_device', deviceId]); state.devices[0].status = 'active'; state.devices[0].reason = null; },
    takeOverDevice(deviceId) { calls.push(['take_over_device', deviceId]); state.devices[0].status = 'paused'; state.devices[0].reason = 'operator_takeover'; },
    revokeDevice(deviceId) { calls.push(['revoke_device', deviceId]); state.devices[0].status = 'revoked'; },
  };
}

test('operator console requires its per-run token and exposes bounded live status', async () => {
  const dispatcher = dispatcherFixture();
  const token = 'a'.repeat(64);
  const consoleServer = createFleetOperatorConsole({ dispatcher, token });
  try {
    const started = await consoleServer.start();
    const denied = await fetch(new URL('/api/status', started.url));
    assert.equal(denied.status, 401);

    const status = await fetch(new URL('/api/status', started.url), {
      headers: { 'x-ae-operator-token': token },
    });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), dispatcher.getStatus());

    const page = await fetch(started.url);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /Pause campaign/);
    assert.match(html, /Take over/);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  } finally {
    await consoleServer.close();
  }
});

test('operator console applies authenticated controls and retains bounded intervention events', async () => {
  const dispatcher = dispatcherFixture();
  const token = 'b'.repeat(64);
  let now = new Date('2026-09-26T22:00:00.000Z').getTime();
  const consoleServer = createFleetOperatorConsole({ dispatcher, token, clock: () => { now += 1_000; return now; } });
  try {
    const { url } = await consoleServer.start();
    const control = async (body) => fetch(new URL('/api/control', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ae-operator-token': token },
      body: JSON.stringify(body),
    });
    assert.equal((await control({ action: 'pause_campaign' })).status, 200);
    assert.equal((await control({ action: 'take_over_device', deviceId: 'device-01' })).status, 200);
    assert.equal((await control({ action: 'resume_device', deviceId: 'device-01' })).status, 200);
    assert.deepEqual(dispatcher.calls, [
      ['pause_campaign'],
      ['take_over_device', 'device-01'],
      ['resume_device', 'device-01'],
    ]);
    assert.deepEqual(consoleServer.getEvents(), [
      {
        type: 'agentenvelope.mobileOperatorIntervention',
        version: 1,
        sequence: 0,
        at: '2026-09-26T22:00:01.000Z',
        action: 'pause_campaign',
        deviceId: null,
        resultingCampaignStatus: 'paused',
        resultingDeviceStatus: null,
        resultingDeviceReason: null,
      },
      {
        type: 'agentenvelope.mobileOperatorIntervention',
        version: 1,
        sequence: 1,
        at: '2026-09-26T22:00:02.000Z',
        action: 'take_over_device',
        deviceId: 'device-01',
        resultingCampaignStatus: 'paused',
        resultingDeviceStatus: 'paused',
        resultingDeviceReason: 'operator_takeover',
      },
      {
        type: 'agentenvelope.mobileOperatorIntervention',
        version: 1,
        sequence: 2,
        at: '2026-09-26T22:00:03.000Z',
        action: 'resume_device',
        deviceId: 'device-01',
        resultingCampaignStatus: 'paused',
        resultingDeviceStatus: 'active',
        resultingDeviceReason: null,
      },
    ]);
  } finally {
    await consoleServer.close();
  }
});

test('operator console rejects malformed controls without invoking the dispatcher', async () => {
  const dispatcher = dispatcherFixture();
  const token = 'c'.repeat(64);
  const consoleServer = createFleetOperatorConsole({ dispatcher, token });
  try {
    const { url } = await consoleServer.start();
    const response = await fetch(new URL('/api/control', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ae-operator-token': token },
      body: JSON.stringify({ action: 'pause_device', deviceId: '../../../../private' }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(dispatcher.calls, []);
  } finally {
    await consoleServer.close();
  }
});
