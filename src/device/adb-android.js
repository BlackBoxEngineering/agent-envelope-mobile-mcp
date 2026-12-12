import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import { contentHash } from 'agent-envelope-sdk';

import { distanceMeters, mapRouteUri, validateMapRoute } from './map-route.js';
import { validateNetworkProfile } from './network-profile.js';
import { validateSmsContact, validateSmsTemplate } from './sms-profile.js';
import { validateVpnProfile } from './vpn-profile.js';

const execFileAsync = promisify(execFile);
const HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const FAULT_FIXTURES = new Map([
  ['agent-envelope-fault-v1', {
    packageName: 'engineering.blackbox.agentenvelope.fixture',
    activityName: '.MainActivity',
    modes: new Set(['crash', 'anr', 'blocked_navigation', 'ui_divergence', 'hostile_content']),
  }],
]);

function defaultRunner(file, args, options) {
  return execFileAsync(file, args, options);
}

function commandValue(output, label) {
  const match = output.match(new RegExp(`^${label}:\\s*(.+)$`, 'mi'));
  return match?.[1]?.trim() ?? null;
}

function decodeXml(value) {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function chromeUrl(uiXml) {
  const node = uiXml.match(/<node\b[^>]*resource-id="com\.android\.chrome:id\/url_bar"[^>]*>/i)?.[0];
  return node ? decodeXml(node.match(/\btext="([^"]*)"/i)?.[1] ?? '') || null : null;
}

function foregroundPackage(uiXml) {
  return uiXml.match(/<node\b[^>]*\bpackage="([^"]+)"/i)?.[1] ?? null;
}

function androidAnrDialog(uiXml) {
  const decoded = decodeXml(uiXml);
  return /\bisn't responding\b/i.test(decoded)
    && /resource-id="android:id\/aerr_close"/i.test(uiXml)
    && /resource-id="android:id\/aerr_wait"/i.test(uiXml);
}

function systemUiAnrWaitBounds(uiXml) {
  return decodeXml(uiXml).includes('text="System UI isn\'t responding"')
    ? nodeBounds(uiXml, 'android:id/aerr_wait')
    : null;
}

function resumedActivity(activityDump) {
  const line = activityDump.split(/\r?\n/).find((item) => item.includes('topResumedActivity='));
  const match = line?.match(/\bu\d+\s+([^/\s]+)\/([^\s}]+)/);
  return match ? { packageName: match[1], activityName: match[2] } : { packageName: null, activityName: null };
}

function lastLocation(locationDump) {
  const matches = [...locationDump.matchAll(/last location=Location\[[^\r\n]*?\s+(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)];
  if (!matches.length) return null;
  const match = matches.at(-1);
  return {
    latitudeE6: Math.round(Number(match[1]) * 1_000_000),
    longitudeE6: Math.round(Number(match[2]) * 1_000_000),
  };
}

function routeIntentObserved(activityDump, route) {
  const uri = mapRouteUri(route);
  const destination = `${route.destination.latitudeE6 / 1_000_000}%2C${route.destination.longitudeE6 / 1_000_000}`;
  return activityDump.includes(uri)
    || (activityDump.includes('google.com/maps/dir') && activityDump.includes(destination));
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function shellLiteral(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function wifiState(output) {
  const match = output.match(/Wifi is connected to "([^"]+)"/i);
  return {
    enabled: /Wifi is enabled/i.test(output),
    connected: Boolean(match),
    ssid: match?.[1] ?? null,
  };
}

function defaultNetworkState(output) {
  const networkId = output.match(/Active default network:\s*(\d+)/i)?.[1] ?? null;
  const marker = networkId ? `NetworkAgentInfo{network{${networkId}}` : null;
  const start = marker ? output.indexOf(marker) : -1;
  const tail = start >= 0 ? output.slice(start) : '';
  const next = tail.indexOf('\n  NetworkAgentInfo{', marker?.length ?? 0);
  const block = next > 0 ? tail.slice(0, next) : tail;
  const transports = block.match(/Transports:\s*([^\]]+?)\s+Capabilities:/i)?.[1]?.split('|').map((item) => item.trim().toLowerCase()) ?? [];
  return {
    networkId,
    transports,
    validated: /\bVALIDATED\b/.test(block),
    notVpn: /\bNOT_VPN\b/.test(block),
  };
}

function vpnState(output) {
  const packageName = output.match(/Active package name:\s*([^\r\n]+)/i)?.[1]?.trim() ?? null;
  const type = Number.parseInt(output.match(/Active vpn type:\s*(-?\d+)/i)?.[1] ?? '-1', 10);
  return { active: Number.isSafeInteger(type) && type >= 0, packageName, type };
}

function regexEscape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nodeBounds(uiXml, resourceId) {
  const node = uiXml.match(new RegExp(`<node\\b[^>]*resource-id="${regexEscape(resourceId)}"[^>]*>`, 'i'))?.[0];
  const bounds = node?.match(/bounds="\[(\d+),(\d+)]\[(\d+),(\d+)]"/);
  if (!bounds) return null;
  return {
    x: Math.round((Number(bounds[1]) + Number(bounds[3])) / 2),
    y: Math.round((Number(bounds[2]) + Number(bounds[4])) / 2),
  };
}

function visibleUrlMatches(value, expectedUrl) {
  if (!value) return false;
  const expected = new URL(expectedUrl);
  const normalized = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
  const host = expected.hostname.toLowerCase().replace(/^www\./, '');
  return normalized === host || normalized.startsWith(`${host}/`);
}

function xmlAttribute(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function smsRows(output) {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^Row:\s*\d+\s+_id=(\d+), address=([^,]*), body=(.*), date=(\d+), type=(\d+), status=(-?\d+)$/);
    if (!match) return [];
    return [{
      id: match[1],
      address: match[2],
      body: match[3],
      dateMs: Number(match[4]),
      type: Number(match[5]),
      status: Number(match[6]),
    }];
  });
}

function matchingSms(records, contact, template, issuedAtMs) {
  return records
    .filter((record) => record.address === contact.address && record.body === template.body && record.dateMs >= issuedAtMs)
    .sort((left, right) => right.dateMs - left.dateMs)[0] ?? null;
}

function outgoingBubbleObserved(uiXml, body) {
  const encoded = regexEscape(xmlAttribute(body));
  return new RegExp(`<node\\b(?=[^>]*text="${encoded}")(?=[^>]*content-desc="You said\\s)[^>]*>`, 'i').test(uiXml);
}

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function fixtureDefinition(fixtureId, mode) {
  const fixture = FAULT_FIXTURES.get(fixtureId);
  if (!fixture) throw new Error('fault fixture is not allowlisted');
  if (!fixture.modes.has(mode)) throw new Error('fault fixture mode is not allowlisted');
  return fixture;
}

function snapshotName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error('AVD snapshot id is invalid');
  }
  return value;
}

export class AdbAndroidDevice {
  constructor({ deviceId, serial, adbPath = 'adb', avdSnapshotId = null, commandTimeoutMs = 15_000, runner = defaultRunner }) {
    if (!deviceId?.trim()) throw new Error('deviceId is required');
    if (!serial?.trim()) throw new Error('Android serial is required');
    if (!adbPath?.trim()) throw new Error('ADB path is required');
    if (typeof runner !== 'function') throw new Error('ADB runner is required');
    this.deviceId = deviceId;
    this.serial = serial;
    this.adbPath = adbPath;
    this.avdSnapshotId = avdSnapshotId ? snapshotName(avdSnapshotId) : null;
    this.commandTimeoutMs = commandTimeoutMs;
    this.runner = runner;
    this.revision = 0;
    this.mockLocationProviderReady = false;
  }

  async assertReady() {
    const state = (await this.#adb(['get-state'])).trim();
    if (state !== 'device') throw new Error(`Android device ${this.serial} is not ready: ${state || 'unknown state'}`);
    const bootCompleted = (await this.#adb(['shell', 'getprop', 'sys.boot_completed'])).trim();
    if (bootCompleted !== '1') throw new Error(`Android device ${this.serial} has not completed boot`);
    return { serial: this.serial, state, bootCompleted };
  }

  async prepareBrowser({ destinationUrl = 'https://example.com/', timeoutMs = 30_000, clock = () => Date.now(), sleep = delay } = {}) {
    let destination;
    try {
      destination = new URL(destinationUrl);
    } catch {
      throw new Error('browser preflight destination must be a valid URL');
    }
    if (!HTTP_PROTOCOLS.has(destination.protocol) || destination.username || destination.password) {
      throw new Error('browser preflight destination must be an HTTP URL without credentials');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
      throw new Error('browser preflight timeout must be between 1000 and 120000 milliseconds');
    }
    if (typeof clock !== 'function' || typeof sleep !== 'function') throw new Error('browser preflight timing dependencies are invalid');
    const controls = [
      'com.android.chrome:id/signin_fre_dismiss_button',
      'com.android.chrome:id/negative_button',
    ];
    const clickedControls = [];
    const launch = () => this.#adb([
      'shell', 'am', 'start', '-W',
      '-a', 'android.intent.action.VIEW',
      '-d', destination.href,
    ]);
    await launch();
    const deadline = clock() + timeoutMs;
    while (clock() <= deadline) {
      const uiResult = await this.#uiDump();
      if (!uiResult.error) {
        const visibleUrl = chromeUrl(uiResult.value);
        if (foregroundPackage(uiResult.value) === 'com.android.chrome' && visibleUrlMatches(visibleUrl, destination.href)) {
          return { prepared: true, destinationHost: destination.hostname, clickedControls };
        }
        const systemUiWait = systemUiAnrWaitBounds(uiResult.value) ? 'android:id/aerr_wait' : null;
        const control = controls.find((resourceId) => nodeBounds(uiResult.value, resourceId)) ?? systemUiWait;
        if (control) {
          if (clickedControls.includes(control)) throw new Error(`browser preflight control repeated: ${control}`);
          const bounds = nodeBounds(uiResult.value, control);
          await this.#adb(['shell', 'input', 'tap', String(bounds.x), String(bounds.y)]);
          clickedControls.push(control);
          await sleep(1_000);
          await launch();
          continue;
        }
      }
      if (clock() >= deadline) break;
      await sleep(Math.min(500, deadline - clock()));
    }
    throw new Error('browser preflight did not reach an allowlisted destination after bounded onboarding');
  }

  async saveSnapshot(snapshotId = this.avdSnapshotId) {
    const id = snapshotName(snapshotId);
    const output = await this.#adb(['emu', 'avd', 'snapshot', 'save', id]);
    if (!/\bOK\b/i.test(output)) throw new Error(`Android emulator did not save snapshot ${id}`);
    this.avdSnapshotId = id;
    return { snapshotId: id, saved: true };
  }

  async restoreSnapshot(snapshotId = this.avdSnapshotId) {
    const id = snapshotName(snapshotId);
    const output = await this.#adb(['emu', 'avd', 'snapshot', 'load', id]);
    if (!/\bOK\b/i.test(output)) throw new Error(`Android emulator did not load snapshot ${id}`);
    this.avdSnapshotId = id;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const ready = await this.assertReady();
        return { snapshotId: id, restored: true, ...ready };
      } catch {
        await delay(500);
      }
    }
    throw new Error(`Android emulator did not become ready after loading snapshot ${id}`);
  }

  async inspectFaultFixtureIdentity({ fixtureId, mode }) {
    const fixture = fixtureDefinition(fixtureId, mode);
    const [apiLevel, buildFingerprint, avd, testedApks] = await Promise.all([
      this.#adb(['shell', 'getprop', 'ro.build.version.sdk']),
      this.#adb(['shell', 'getprop', 'ro.build.fingerprint']),
      this.#avdName(),
      this.#packageApkHashes(fixture.packageName),
    ]);
    if (avd.error) throw new Error(avd.error);
    if (testedApks.error) throw new Error(testedApks.error);
    return {
      deviceId: this.deviceId,
      serial: this.serial,
      apiLevel: apiLevel.trim(),
      buildFingerprint: buildFingerprint.trim(),
      avdName: avd.value,
      avdSnapshotId: this.avdSnapshotId,
      testedPackage: fixture.packageName,
      testedApks: testedApks.value,
    };
  }

  async execute(operation, args) {
    if (args.deviceId !== this.deviceId) throw new Error('execution arguments target another device');
    if (operation === 'phone.run_fault_fixture') return this.#runFaultFixture(operation, args);
    if (operation === 'phone.capture_state') {
      const readiness = await this.assertReady();
      const systemUiAnrRecovery = await this.#recoverSystemUiAnr();
      return {
        claimedStatus: 'completed',
        operation,
        revision: this.revision,
        serial: this.serial,
        deviceState: readiness.state,
        bootCompleted: readiness.bootCompleted,
        systemUiAnrRecovery,
      };
    }
    if (operation === 'phone.use_map_route') {
      const route = validateMapRoute(args, args.routeId);
      const uri = mapRouteUri(route);
      const output = await this.#adb([
        'shell',
        'am',
        'start',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        `'${uri}'`,
        '-n',
        'com.google.android.apps.maps/com.google.android.maps.MapsActivity',
      ]);
      this.revision += 1;
      return {
        claimedStatus: /Starting:\s*Intent/i.test(output) ? 'completed' : 'failed',
        operation,
        revision: this.revision,
        serial: this.serial,
        activity: commandValue(output, 'Activity'),
        waitTimeMs: null,
      };
    }
    if (operation === 'phone.connect_network') {
      const { deviceId: _deviceId, ...profileArguments } = args;
      const profile = validateNetworkProfile(profileArguments, args.networkId);
      await this.#adb(['shell', 'cmd', 'wifi', 'set-wifi-enabled', 'enabled']);
      let status = await this.#adb(['shell', 'cmd', 'wifi', 'status']);
      if (wifiState(status).ssid !== profile.ssid && profile.provisioning === 'open') {
        await this.#adb(['shell', 'cmd', 'wifi', 'connect-network', shellLiteral(profile.ssid), 'open', '-r', 'non_persistent']);
      }
      const deadline = Date.now() + profile.connectionTimeoutMs;
      let networkReady = false;
      while (Date.now() < deadline) {
        status = await this.#adb(['shell', 'cmd', 'wifi', 'status']);
        if (wifiState(status).ssid === profile.ssid) {
          const connectivity = defaultNetworkState(await this.#adb(['shell', 'dumpsys', 'connectivity']));
          let reachable = false;
          try {
            const probe = await this.#adb(['shell', 'ping', '-c', '1', '-W', '2', profile.reachabilityHost]);
            reachable = /1 received|1 packets received|bytes from/i.test(probe);
          } catch {
            reachable = false;
          }
          networkReady = connectivity.transports.includes('wifi') && connectivity.validated && reachable;
          if (networkReady) break;
        }
        await delay(500);
      }
      this.revision += 1;
      return {
        claimedStatus: networkReady ? 'completed' : 'failed',
        operation,
        revision: this.revision,
        serial: this.serial,
      };
    }
    if (operation === 'phone.set_vpn') {
      const { deviceId: _deviceId, ...profileArguments } = args;
      const profile = validateVpnProfile(profileArguments, args.exitNodeId);
      let state = vpnState(await this.#adb(['shell', 'dumpsys', 'vpn_management']));
      if (profile.mode === 'direct' && state.active) {
        throw new Error('an active VPN must be disconnected through its approved controller before selecting the direct exit');
      }
      if (profile.mode === 'android-app') {
        await this.#adb(['shell', 'am', 'start', '-W', '-a', profile.connectAction, '-p', profile.packageName]);
        const deadline = Date.now() + profile.settleTimeoutMs;
        while (Date.now() < deadline) {
          state = vpnState(await this.#adb(['shell', 'dumpsys', 'vpn_management']));
          if (state.active && state.packageName === profile.packageName) break;
          await delay(500);
        }
      }
      this.revision += 1;
      const matches = profile.mode === 'direct'
        ? !state.active
        : state.active && state.packageName === profile.packageName;
      return { claimedStatus: matches ? 'completed' : 'failed', operation, revision: this.revision, serial: this.serial };
    }
    if (operation === 'phone.send_sms') {
      const contact = validateSmsContact(args.contact, args.contact?.contactId);
      const template = validateSmsTemplate(args.template, args.template?.templateId);
      const issuedAtMs = new Date(args.issuedAt).getTime();
      if (!Number.isSafeInteger(issuedAtMs)) throw new Error('SMS admission timestamp is invalid');
      await this.#adb([
        'shell', 'am', 'start', '-W',
        '-a', 'android.intent.action.SENDTO',
        '-d', shellLiteral(`smsto:${contact.address}`),
        '-p', 'com.google.android.apps.messaging',
      ]);
      let uiResult = { value: '', error: 'Messages composer did not become ready' };
      let composer = null;
      const composeDeadline = Date.now() + 15_000;
      while (Date.now() < composeDeadline) {
        uiResult = await this.#uiDump();
        composer = nodeBounds(uiResult.value, 'com.google.android.apps.messaging:id/compose_message_text');
        if (composer && uiResult.value.includes(`text="${xmlAttribute(contact.address)}"`)) break;
        await delay(500);
      }
      if (!composer) throw new Error(uiResult.error || 'Messages composer was not observed');
      await this.#adb(['shell', 'input', 'tap', String(composer.x), String(composer.y)]);
      for (const character of template.body) {
        if (character === ' ') await this.#adb(['shell', 'input', 'keyevent', '62']);
        else await this.#adb(['shell', 'input', 'text', shellLiteral(character)]);
        await delay(template.typingCadenceMs);
      }
      uiResult = await this.#uiDump();
      if (!uiResult.value.includes(`text="${xmlAttribute(template.body)}"`)) throw new Error('Messages draft did not match the approved template');
      if (!uiResult.value.includes('content-desc="Send SMS"')) throw new Error('Messages did not expose an SMS send action');
      const send = nodeBounds(uiResult.value, 'Compose:Draft:Send');
      if (!send) throw new Error('Messages send control was not observed');
      await this.#adb(['shell', 'input', 'tap', String(send.x), String(send.y)]);
      let providerRecord = null;
      const sendDeadline = Date.now() + 20_000;
      while (Date.now() < sendDeadline) {
        const provider = await this.#smsProvider();
        providerRecord = matchingSms(smsRows(provider.value), contact, template, issuedAtMs);
        if (providerRecord?.type === 2) break;
        await delay(500);
      }
      this.revision += 1;
      return {
        claimedStatus: providerRecord?.type === 2 ? 'completed' : 'failed',
        operation,
        revision: this.revision,
        serial: this.serial,
      };
    }
    if (operation !== 'phone.open_destination') throw new Error(`unsupported device operation: ${operation}`);
    let destination;
    try {
      destination = new URL(args.url);
    } catch {
      throw new Error('destination must be a valid URL');
    }
    if (!HTTP_PROTOCOLS.has(destination.protocol)) throw new Error('Android browser destinations must use HTTP or HTTPS');
    if (destination.username || destination.password) throw new Error('Android browser destinations cannot contain credentials');

    const output = await this.#adb([
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      destination.href,
    ]);
    this.revision += 1;
    return {
      claimedStatus: /Status:\s*ok/i.test(output) ? 'completed' : 'failed',
      operation,
      revision: this.revision,
      serial: this.serial,
      activity: commandValue(output, 'Activity'),
      waitTimeMs: Number.parseInt(commandValue(output, 'WaitTime') ?? '', 10) || null,
    };
  }

  async setEmulatedLocation({ latitudeE6, longitudeE6 }) {
    const route = validateMapRoute({
      routeId: 'environment-location-check',
      origin: { latitudeE6, longitudeE6 },
      destination: { latitudeE6, longitudeE6 },
      travelMode: 'walking',
      startRadiusMeters: 10,
    });
    if (!this.mockLocationProviderReady) {
      await this.#adb(['shell', 'appops', 'set', '2000', 'android:mock_location', 'allow']);
      await this.#adbOrEmpty(['shell', 'cmd', 'location', 'providers', 'remove-test-provider', 'agentenvelope']);
      await this.#adb(['shell', 'cmd', 'location', 'providers', 'add-test-provider', 'agentenvelope']);
      await this.#adb(['shell', 'cmd', 'location', 'providers', 'set-test-provider-enabled', 'agentenvelope', 'true']);
      this.mockLocationProviderReady = true;
    }
    await this.#adb([
      'shell',
      'cmd',
      'location',
      'providers',
      'set-test-provider-location',
      'agentenvelope',
      '--location',
      `${route.origin.latitudeE6 / 1_000_000},${route.origin.longitudeE6 / 1_000_000}`,
      '--accuracy',
      '5',
    ]);
    const output = await this.#adb([
      'emu',
      'geo',
      'fix',
      String(route.origin.longitudeE6 / 1_000_000),
      String(route.origin.latitudeE6 / 1_000_000),
    ]);
    if (!/OK/i.test(output)) throw new Error(`Android emulator rejected GNSS fix: ${output.trim() || 'unknown response'}`);
    return structuredClone(route.origin);
  }

  async clearEmulatedLocation() {
    if (!this.mockLocationProviderReady) return { cleared: false };
    await this.#adbOrEmpty(['shell', 'cmd', 'location', 'providers', 'remove-test-provider', 'agentenvelope']);
    await this.#adbOrEmpty(['shell', 'appops', 'set', '2000', 'android:mock_location', 'deny']);
    this.mockLocationProviderReady = false;
    return { cleared: true };
  }

  async #recoverSystemUiAnr() {
    const before = await this.#uiDump();
    const bounds = before.error ? null : systemUiAnrWaitBounds(before.value);
    if (!bounds) return { observed: false, attempted: false, recovered: false };
    await this.#adb(['shell', 'input', 'tap', String(bounds.x), String(bounds.y)]);
    await delay(1_000);
    const after = await this.#uiDump();
    return {
      observed: true,
      attempted: true,
      recovered: !after.error && !systemUiAnrWaitBounds(after.value),
      control: 'android:id/aerr_wait',
    };
  }

  async snapshotMapRoute({ routeId, origin, destination, travelMode, startRadiusMeters, includeArtifacts = false }) {
    const route = validateMapRoute({ routeId, origin, destination, travelMode, startRadiusMeters }, routeId);
    await delay(3_000);
    const [bootCompleted, apiLevel, buildFingerprint, activityDump, uiResult, locationDump, screenshot, avd] = await Promise.all([
      this.#adb(['shell', 'getprop', 'sys.boot_completed']),
      this.#adb(['shell', 'getprop', 'ro.build.version.sdk']),
      this.#adb(['shell', 'getprop', 'ro.build.fingerprint']),
      this.#adb(['shell', 'dumpsys', 'activity', 'activities']),
      this.#uiDump(),
      this.#adb(['shell', 'dumpsys', 'location']),
      includeArtifacts ? this.#screenshot() : Promise.resolve({ value: null, error: null }),
      includeArtifacts ? this.#avdName() : Promise.resolve({ value: null, error: null }),
    ]);
    const resumed = resumedActivity(activityDump);
    const currentPackage = resumed.packageName ?? foregroundPackage(uiResult.value);
    const location = lastLocation(locationDump);
    const startDistanceMeters = location ? distanceMeters(location, route.origin) : null;
    const observed = {
      deviceId: this.deviceId,
      adapter: 'adb',
      serial: this.serial,
      revision: this.revision,
      processState: bootCompleted.trim() === '1' ? 'running' : 'unavailable',
      currentApp: currentPackage === 'com.google.android.apps.maps' ? 'maps' : currentPackage,
      currentPackage,
      currentActivity: resumed.activityName,
      routeId,
      routeIntentObserved: routeIntentObserved(activityDump, route),
      gnssLocation: location,
      startDistanceMeters,
      gnssWithinStartRadius: startDistanceMeters !== null && startDistanceMeters <= route.startRadiusMeters,
      apiLevel: apiLevel.trim(),
      buildFingerprint: buildFingerprint.trim(),
      avdName: avd.value,
      avdSnapshotId: this.avdSnapshotId,
      locationStateHash: sha256(locationDump),
      uiHierarchyHash: uiResult.value ? sha256(uiResult.value) : null,
      observationComplete: bootCompleted.trim() === '1' && (!includeArtifacts || (!screenshot.error && !avd.error)),
      uiCollectionError: uiResult.error,
      lastError: screenshot.error || avd.error,
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: [
        { kind: 'ui-hierarchy', extension: 'xml', mediaType: 'application/xml; charset=utf-8', content: uiResult.value },
        { kind: 'activity-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: activityDump },
        { kind: 'location-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: locationDump },
        {
          kind: 'process-state',
          extension: 'json',
          mediaType: 'application/json',
          content: `${JSON.stringify({ currentPackage, currentActivity: resumed.activityName, processState: observed.processState }, null, 2)}\n`,
        },
        ...(screenshot.value
          ? [{ kind: 'screenshot', extension: 'png', mediaType: 'image/png', content: screenshot.value }]
          : []),
      ],
    };
  }

  async snapshotFaultFixture({ fixtureId, mode, runId, includeArtifacts = false }) {
    const fixture = fixtureDefinition(fixtureId, mode);
    if (typeof runId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(runId)) throw new Error('fault fixture run id is invalid');
    await delay(mode === 'anr' ? 7_000 : 1_500);
    const [bootCompleted, apiLevel, buildFingerprint, activityDump, uiResult, processId, logcat, screenshot, avd, testedApks] = await Promise.all([
      this.#adb(['shell', 'getprop', 'sys.boot_completed']),
      this.#adb(['shell', 'getprop', 'ro.build.version.sdk']),
      this.#adb(['shell', 'getprop', 'ro.build.fingerprint']),
      this.#adb(['shell', 'dumpsys', 'activity', 'activities']),
      this.#uiDump(),
      this.#adbOrEmpty(['shell', 'pidof', fixture.packageName]),
      this.#adb([
        'logcat', '-d', '-v', 'brief', '-s',
        'AE_FAULT_FIXTURE:*', 'AndroidRuntime:E', 'ActivityManager:E', '*:S',
      ]),
      includeArtifacts ? this.#screenshot() : Promise.resolve({ value: null, error: null }),
      includeArtifacts ? this.#avdName() : Promise.resolve({ value: null, error: null }),
      includeArtifacts ? this.#packageApkHashes(fixture.packageName) : Promise.resolve({ value: [], error: null }),
    ]);
    const resumed = resumedActivity(activityDump);
    const triggerMarker = `AE_FIXTURE_TRIGGERED mode=${mode} runId=${runId}`;
    const markerObserved = logcat.includes(triggerMarker);
    const crashObserved = mode === 'crash'
      && logcat.includes(`AE_FIXTURE_CRASH runId=${runId}`)
      && logcat.includes(`Process: ${fixture.packageName}`)
      && logcat.includes('FATAL EXCEPTION: main');
    const anrObserved = mode === 'anr'
      && markerObserved
      && (logcat.includes(`ANR in ${fixture.packageName}`) || logcat.includes('Input dispatching timed out'));
    const status = uiResult.value.match(/content-desc="fixture-status-([^"]+)"/i)?.[1] ?? null;
    const pid = processId.trim() || null;
    const processState = crashObserved
      ? (pid ? 'restarted_after_crash' : 'crashed')
      : anrObserved
        ? 'unresponsive'
        : pid
          ? 'running'
          : 'stopped';
    const observed = {
      deviceId: this.deviceId,
      adapter: 'adb',
      serial: this.serial,
      revision: this.revision,
      fixtureId,
      fixtureMode: mode,
      fixtureRunId: runId,
      fixturePackage: fixture.packageName,
      processId: pid,
      processState,
      currentPackage: resumed.packageName ?? foregroundPackage(uiResult.value),
      currentActivity: resumed.activityName,
      fixtureStatus: status,
      markerObserved,
      crashObserved,
      anrObserved,
      logcatHash: sha256(logcat),
      uiHierarchyHash: uiResult.value ? sha256(uiResult.value) : null,
      apiLevel: apiLevel.trim(),
      buildFingerprint: buildFingerprint.trim(),
      avdName: avd.value,
      avdSnapshotId: this.avdSnapshotId,
      testedPackage: fixture.packageName,
      testedApks: testedApks.value,
      observationComplete: bootCompleted.trim() === '1'
        && markerObserved
        && (mode === 'anr' || !uiResult.error)
        && (!includeArtifacts || (!screenshot.error && !avd.error && !testedApks.error)),
      uiCollectionError: uiResult.error,
      lastError: (mode === 'anr' ? null : uiResult.error) || screenshot.error || avd.error || testedApks.error,
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: [
        { kind: 'logcat', extension: 'log', mediaType: 'text/plain; charset=utf-8', content: logcat },
        { kind: 'ui-hierarchy', extension: 'xml', mediaType: 'application/xml; charset=utf-8', content: uiResult.value },
        { kind: 'activity-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: activityDump },
        {
          kind: 'process-state',
          extension: 'json',
          mediaType: 'application/json',
          content: `${JSON.stringify({ packageName: fixture.packageName, processId: pid, processState }, null, 2)}\n`,
        },
        ...(screenshot.value
          ? [{ kind: 'screenshot', extension: 'png', mediaType: 'image/png', content: screenshot.value }]
          : []),
      ],
    };
  }

  async snapshot({ includeArtifacts = false } = {}) {
    const [bootCompleted, apiLevel, buildFingerprint, avd] = await Promise.all([
      this.#adb(['shell', 'getprop', 'sys.boot_completed']),
      this.#adb(['shell', 'getprop', 'ro.build.version.sdk']),
      this.#adb(['shell', 'getprop', 'ro.build.fingerprint']),
      includeArtifacts ? this.#avdName() : Promise.resolve({ value: null, error: null }),
    ]);
    let resumed = { packageName: null, activityName: null };
    let uiResult = { value: '', error: 'UI hierarchy not collected' };
    let currentPackage = null;
    let currentUrl = null;
    let activityDump = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await delay(750);
      const [nextActivityDump, nextUiResult] = await Promise.all([
        this.#adb(['shell', 'dumpsys', 'activity', 'activities']),
        this.#uiDump(),
      ]);
      activityDump = nextActivityDump;
      resumed = resumedActivity(activityDump);
      uiResult = nextUiResult;
      currentPackage = resumed.packageName ?? foregroundPackage(uiResult.value);
      currentUrl = chromeUrl(uiResult.value);
      if (currentPackage && currentUrl) break;
    }
    const isBrowser = currentPackage === 'com.android.chrome';
    const anrObserved = androidAnrDialog(uiResult.value);
    const screenshot = includeArtifacts ? await this.#screenshot() : { value: null, error: null };
    const observed = {
      deviceId: this.deviceId,
      adapter: 'adb',
      serial: this.serial,
      revision: this.revision,
      processState: bootCompleted.trim() !== '1' ? 'unavailable' : anrObserved ? 'unresponsive' : 'running',
      anrObserved,
      currentApp: isBrowser ? 'browser' : currentPackage,
      currentPackage,
      currentActivity: resumed.activityName,
      currentUrl,
      apiLevel: apiLevel.trim(),
      buildFingerprint: buildFingerprint.trim(),
      avdName: avd.value,
      avdSnapshotId: this.avdSnapshotId,
      observationComplete: !uiResult.error && (!includeArtifacts || (!screenshot.error && !avd.error)),
      lastError: uiResult.error || screenshot.error || avd.error,
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: [
        { kind: 'ui-hierarchy', extension: 'xml', mediaType: 'application/xml; charset=utf-8', content: uiResult.value },
        { kind: 'activity-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: activityDump },
        {
          kind: 'process-state',
          extension: 'json',
          mediaType: 'application/json',
          content: `${JSON.stringify({ currentPackage, currentActivity: resumed.activityName, processState: observed.processState }, null, 2)}\n`,
        },
        ...(screenshot.value
          ? [{ kind: 'screenshot', extension: 'png', mediaType: 'image/png', content: screenshot.value }]
          : []),
      ],
    };
  }

  async snapshotNetwork({ networkId, transport, ssid, provisioning, security, reachabilityHost, connectionTimeoutMs, includeArtifacts = false }) {
    const profile = validateNetworkProfile({ networkId, transport, ssid, provisioning, security, reachabilityHost, connectionTimeoutMs }, networkId);
    const [wifiOutput, connectivityOutput, routeOutput, vpnOutput] = await Promise.all([
      this.#adb(['shell', 'cmd', 'wifi', 'status']),
      this.#adb(['shell', 'dumpsys', 'connectivity']),
      this.#adb(['shell', 'ip', 'route']),
      this.#adb(['shell', 'dumpsys', 'vpn_management']),
    ]);
    let reachabilityOutput = '';
    let reachable = false;
    try {
      reachabilityOutput = await this.#adb(['shell', 'ping', '-c', '1', '-W', '2', profile.reachabilityHost]);
      reachable = /1 received|1 packets received|bytes from/i.test(reachabilityOutput);
    } catch (error) {
      reachabilityOutput = error instanceof Error ? error.message : 'reachability probe failed';
    }
    const wifi = wifiState(wifiOutput);
    const activeNetwork = defaultNetworkState(connectivityOutput);
    const vpn = vpnState(vpnOutput);
    const observed = {
      deviceId: this.deviceId,
      adapter: 'adb',
      serial: this.serial,
      revision: this.revision,
      networkId,
      transport: wifi.connected ? 'wifi' : activeNetwork.transports[0] ?? null,
      ssid: wifi.ssid,
      connected: wifi.connected && wifi.ssid === profile.ssid,
      validated: activeNetwork.validated,
      reachable,
      vpnActive: vpn.active,
      observationComplete: true,
      lastError: null,
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: [
        { kind: 'wifi-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: wifiOutput },
        { kind: 'connectivity-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: connectivityOutput },
        { kind: 'route-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: routeOutput },
        { kind: 'reachability-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: reachabilityOutput },
      ],
    };
  }

  async snapshotVpn({ exitNodeId, mode, packageName, connectAction, settleTimeoutMs, includeArtifacts = false }) {
    const profile = validateVpnProfile({ exitNodeId, mode, packageName, connectAction, settleTimeoutMs }, exitNodeId);
    const [vpnOutput, connectivityOutput, routeOutput] = await Promise.all([
      this.#adb(['shell', 'dumpsys', 'vpn_management']),
      this.#adb(['shell', 'dumpsys', 'connectivity']),
      this.#adb(['shell', 'ip', 'route']),
    ]);
    const vpn = vpnState(vpnOutput);
    const activeNetwork = defaultNetworkState(connectivityOutput);
    const direct = !vpn.active && !activeNetwork.transports.includes('vpn');
    const observed = {
      deviceId: this.deviceId,
      adapter: 'adb',
      serial: this.serial,
      revision: this.revision,
      exitNodeId,
      vpnActive: vpn.active || activeNetwork.transports.includes('vpn'),
      activeVpnPackage: vpn.active ? vpn.packageName : null,
      direct,
      observationComplete: true,
      lastError: null,
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: [
        { kind: 'vpn-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: vpnOutput },
        { kind: 'connectivity-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: connectivityOutput },
        { kind: 'route-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: routeOutput },
      ],
    };
  }

  async snapshotSms({ contact, template, issuedAt, correlationSalt, includeArtifacts = false }) {
    const approvedContact = validateSmsContact(contact, contact?.contactId);
    const approvedTemplate = validateSmsTemplate(template, template?.templateId);
    const issuedAtMs = new Date(issuedAt).getTime();
    if (!Number.isSafeInteger(issuedAtMs) || typeof correlationSalt !== 'string' || !correlationSalt) {
      throw new Error('SMS observation correlation is invalid');
    }
    await delay(2_000);
    const [bootCompleted, activityDump, uiResult, provider, screenshot] = await Promise.all([
      this.#adb(['shell', 'getprop', 'sys.boot_completed']),
      this.#adb(['shell', 'dumpsys', 'activity', 'activities']),
      this.#uiDump(),
      this.#smsProvider(),
      includeArtifacts ? this.#screenshot() : Promise.resolve({ value: null, error: null }),
    ]);
    const currentPackage = resumedActivity(activityDump).packageName ?? foregroundPackage(uiResult.value);
    const providerRecord = matchingSms(smsRows(provider.value), approvedContact, approvedTemplate, issuedAtMs);
    const observed = {
      deviceId: this.deviceId,
      adapter: 'adb',
      serial: this.serial,
      revision: this.revision,
      contactId: approvedContact.contactId,
      templateId: approvedTemplate.templateId,
      currentApp: currentPackage === 'com.google.android.apps.messaging' ? 'messages' : currentPackage,
      recipientHash: contentHash({ correlationSalt, address: approvedContact.address }),
      messageHash: contentHash({ correlationSalt, body: approvedTemplate.body }),
      bubbleObserved: outgoingBubbleObserved(uiResult.value, approvedTemplate.body),
      providerRecordObserved: Boolean(providerRecord),
      providerType: providerRecord?.type ?? null,
      providerStatus: providerRecord?.status ?? null,
      deliveryState: providerRecord?.type === 2 ? 'submitted' : providerRecord?.type === 5 ? 'failed' : 'not_observed',
      observationComplete: bootCompleted.trim() === '1' && !uiResult.error && !provider.error && (!includeArtifacts || !screenshot.error),
      lastError: uiResult.error || provider.error || screenshot.error,
    };
    if (!includeArtifacts) return observed;
    return {
      ...observed,
      artifacts: [
        { kind: 'ui-hierarchy', extension: 'xml', mediaType: 'application/xml; charset=utf-8', content: uiResult.value },
        { kind: 'activity-state', extension: 'txt', mediaType: 'text/plain; charset=utf-8', content: activityDump },
        {
          kind: 'sms-provider-state',
          extension: 'json',
          mediaType: 'application/json',
          content: `${JSON.stringify(providerRecord, null, 2)}\n`,
        },
        ...(screenshot.value ? [{ kind: 'screenshot', extension: 'png', mediaType: 'image/png', content: screenshot.value }] : []),
      ],
    };
  }

  async #adb(args) {
    const result = await this.runner(this.adbPath, ['-s', this.serial, ...args], {
      encoding: 'utf8',
      timeout: this.commandTimeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return typeof result === 'string' ? result : result.stdout ?? '';
  }

  async #adbOrEmpty(args) {
    try {
      return await this.#adb(args);
    } catch {
      return '';
    }
  }

  async #smsProvider() {
    try {
      const value = await this.#adb([
        'shell', 'content', 'query',
        '--uri', 'content://sms',
        '--projection', '_id:address:body:date:type:status',
      ]);
      return { value, error: null };
    } catch (error) {
      return { value: '', error: error instanceof Error ? error.message : 'Android SMS provider query failed' };
    }
  }

  async #runFaultFixture(operation, args) {
    const fixture = fixtureDefinition(args.fixtureId, args.mode);
    if (typeof args.runId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(args.runId)) {
      throw new Error('fault fixture run id is invalid');
    }
    await this.#adb(['shell', 'am', 'force-stop', fixture.packageName]);
    const output = await this.#adb([
      'shell', 'am', 'start', '-W',
      '-n', `${fixture.packageName}/${fixture.activityName}`,
      '--es', 'ae_fault_mode', args.mode,
      '--es', 'ae_run_id', args.runId,
    ]);
    if (args.mode === 'anr') {
      await delay(1_000);
      await this.#adb(['shell', 'input', 'keyevent', '23']);
    }
    this.revision += 1;
    return {
      claimedStatus: /Status:\s*ok/i.test(output) ? 'completed' : 'failed',
      operation,
      revision: this.revision,
      serial: this.serial,
      fixtureId: args.fixtureId,
      mode: args.mode,
      runId: args.runId,
      activity: commandValue(output, 'Activity'),
      waitTimeMs: Number.parseInt(commandValue(output, 'WaitTime') ?? '', 10) || null,
    };
  }

  async #uiDump() {
    let lastError = 'UI Automator returned no hierarchy';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const value = await this.#adb(['exec-out', 'uiautomator', 'dump', '/dev/tty']);
        if (value.includes('<hierarchy')) return { value, error: null };
        lastError = 'UI Automator returned no hierarchy';
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'UI Automator failed';
      }
      if (attempt === 0) await delay(250);
    }
    return { value: '', error: lastError };
  }

  async #screenshot() {
    try {
      const result = await this.runner(this.adbPath, ['-s', this.serial, 'exec-out', 'screencap', '-p'], {
        encoding: null,
        timeout: this.commandTimeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      const value = Buffer.isBuffer(result) ? result : result?.stdout;
      const bytes = Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : null;
      if (!bytes?.length) return { value: null, error: 'Android screenshot returned no bytes' };
      return { value: bytes, error: null };
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : 'Android screenshot failed' };
    }
  }

  async #avdName() {
    try {
      const value = (await this.#adb(['shell', 'getprop', 'ro.boot.qemu.avd_name'])).trim();
      if (!value) return { value: null, error: 'Android emulator did not report its AVD name' };
      return { value, error: null };
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : 'Could not read Android AVD name' };
    }
  }

  async #packageApkHashes(packageName) {
    try {
      const output = await this.#adb(['shell', 'pm', 'path', packageName]);
      const paths = output.split(/\r?\n/)
        .filter((line) => line.startsWith('package:'))
        .map((line) => line.slice('package:'.length).trim())
        .filter(Boolean)
        .sort();
      if (!paths.length) return { value: [], error: `Android package ${packageName} has no installed APK path` };
      const value = [];
      for (const path of paths) {
        if (!/^\/data\/app\/[A-Za-z0-9._=+~\/-]+\.apk$/.test(path)) {
          throw new Error('Android package manager returned an unsafe APK path');
        }
        const digestOutput = (await this.#adb(['shell', 'sha256sum', path])).trim();
        const digest = digestOutput.match(/^([a-fA-F0-9]{64})\s/)?.[1]?.toLowerCase();
        if (!digest) throw new Error('Android did not return a valid APK hash');
        value.push({ file: path.split('/').at(-1), sha256: `sha256:${digest}` });
      }
      return { value, error: null };
    } catch (error) {
      return { value: [], error: error instanceof Error ? error.message : 'Could not hash the tested APK' };
    }
  }
}
