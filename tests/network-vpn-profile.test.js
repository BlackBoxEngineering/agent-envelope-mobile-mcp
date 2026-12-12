import assert from 'node:assert/strict';
import test from 'node:test';

import { validateNetworkProfile } from '../src/device/network-profile.js';
import { validateVpnProfile } from '../src/device/vpn-profile.js';

test('network profiles bind an opaque id without carrying credentials', () => {
  assert.deepEqual(validateNetworkProfile({
    transport: 'wifi',
    ssid: 'AndroidWifi',
    provisioning: 'existing',
    security: 'open',
    reachabilityHost: '10.0.2.2',
  }, 'wifi-nominal'), {
    networkId: 'wifi-nominal',
    transport: 'wifi',
    ssid: 'AndroidWifi',
    provisioning: 'existing',
    security: 'open',
    reachabilityHost: '10.0.2.2',
    connectionTimeoutMs: 20_000,
  });
  assert.throws(() => validateNetworkProfile({
    transport: 'wifi', ssid: 'private', security: 'wpa2', reachabilityHost: '10.0.2.2',
  }, 'private'), /credentials must be provisioned outside/);
  assert.throws(() => validateNetworkProfile({
    transport: 'wifi', ssid: 'private', security: 'provisioned', reachabilityHost: '10.0.2.2', password: 'must-not-enter-profile',
  }, 'private'), /field is not allowed: password/);
  assert.equal(validateNetworkProfile({
    transport: 'wifi', ssid: 'DeviceLab', security: 'provisioned', reachabilityHost: 'lab.invalid',
  }, 'device-lab').security, 'provisioned');
});

test('VPN profiles distinguish a direct route from an allowlisted Android controller', () => {
  assert.deepEqual(validateVpnProfile({ mode: 'direct' }, 'direct'), {
    exitNodeId: 'direct', mode: 'direct', settleTimeoutMs: 20_000,
  });
  assert.deepEqual(validateVpnProfile({
    mode: 'android-app',
    packageName: 'engineering.blackbox.agentenvelope.vpn',
    connectAction: 'engineering.blackbox.agentenvelope.vpn.CONNECT_LAB_EXIT_A',
  }, 'lab-exit-a'), {
    exitNodeId: 'lab-exit-a',
    mode: 'android-app',
    packageName: 'engineering.blackbox.agentenvelope.vpn',
    connectAction: 'engineering.blackbox.agentenvelope.vpn.CONNECT_LAB_EXIT_A',
    settleTimeoutMs: 20_000,
  });
  assert.throws(() => validateVpnProfile({ mode: 'direct', packageName: 'unsafe.example' }, 'direct'), /cannot contain/);
  assert.throws(() => validateVpnProfile({ mode: 'android-app', packageName: 'safe.example.vpn', connectAction: 'safe.example.CONNECT', privateKey: 'forbidden' }, 'lab'), /field is not allowed: privateKey/);
});
