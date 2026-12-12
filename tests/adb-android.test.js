import assert from 'node:assert/strict';
import test from 'node:test';

import { AdbAndroidDevice } from '../src/device/adb-android.js';

function fixtureRunner(calls, {
  browserUiXml = '<hierarchy><node text="example.com" resource-id="com.android.chrome:id/url_bar" /></hierarchy>',
} = {}) {
  let activePackage = 'com.android.chrome';
  let routeUri = null;
  let location = { latitude: 52.0344, longitude: -0.7747 };
  let wifiEnabled = true;
  let smsDraft = '';
  let smsSent = false;
  let smsDate = 0;
  return async (file, args, options) => {
    calls.push({ file, args, options });
    const command = args.slice(2).join(' ');
    if (command === 'get-state') return { stdout: 'device\n', stderr: '' };
    if (command === 'shell getprop sys.boot_completed') return { stdout: '1\n', stderr: '' };
    if (command === 'shell getprop ro.build.version.sdk') return { stdout: '35\n', stderr: '' };
    if (command === 'shell getprop ro.build.fingerprint') return { stdout: 'google/test/fingerprint\n', stderr: '' };
    if (command === 'shell getprop ro.boot.qemu.avd_name') return { stdout: 'Medium_Phone_API_35\n', stderr: '' };
    if (command === 'shell cmd wifi set-wifi-enabled enabled') {
      wifiEnabled = true;
      return { stdout: '', stderr: '' };
    }
    if (command === 'shell cmd wifi status') {
      return { stdout: wifiEnabled ? 'Wifi is enabled\nWifi is connected to "AndroidWifi"\n' : 'Wifi is disabled\n', stderr: '' };
    }
    if (command === 'shell dumpsys connectivity') {
      return {
        stdout: 'Active default network: 101\nCurrent Networks:\n  NetworkAgentInfo{network{101} ni{WIFI CONNECTED} nc{[ Transports: WIFI Capabilities: INTERNET&VALIDATED&NOT_VPN ]}}\n',
        stderr: '',
      };
    }
    if (command === 'shell dumpsys vpn_management') {
      return { stdout: 'VPNs:\n  0: [Legacy VPN]\n    Active package name: [Legacy VPN]\n    Active vpn type: -1\n', stderr: '' };
    }
    if (command === 'shell ip route') return { stdout: '10.0.2.0/24 dev wlan0 src 10.0.2.16\n', stderr: '' };
    if (command === 'shell ping -c 1 -W 2 10.0.2.2') {
      return { stdout: '64 bytes from 10.0.2.2\n1 packets transmitted, 1 received\n', stderr: '' };
    }
    if (command === 'shell pm path engineering.blackbox.agentenvelope.fixture') {
      return { stdout: 'package:/data/app/~~safe/engineering.blackbox.agentenvelope.fixture-safe/base.apk\n', stderr: '' };
    }
    if (command.startsWith('shell sha256sum /data/app/')) {
      return { stdout: `${'a'.repeat(64)}  /data/app/safe/base.apk\n`, stderr: '' };
    }
    if (command.startsWith('emu avd snapshot save ') || command.startsWith('emu avd snapshot load ')) {
      return { stdout: 'OK\n', stderr: '' };
    }
    if (command.startsWith('emu geo fix ')) {
      const [, , , longitude, latitude] = command.split(' ');
      location = { latitude: Number(latitude), longitude: Number(longitude) };
      return { stdout: 'OK\n', stderr: '' };
    }
    if (command === 'shell appops set 2000 android:mock_location allow'
      || command === 'shell appops set 2000 android:mock_location deny'
      || command === 'shell cmd location providers remove-test-provider agentenvelope'
      || command === 'shell cmd location providers add-test-provider agentenvelope'
      || command === 'shell cmd location providers set-test-provider-enabled agentenvelope true'
      || command.startsWith('shell cmd location providers set-test-provider-location agentenvelope --location ')) {
      return { stdout: '', stderr: '' };
    }
    if (command === 'shell dumpsys activity activities') {
      if (activePackage === 'com.google.android.apps.messaging') {
        return { stdout: 'topResumedActivity=ActivityRecord{abc u0 com.google.android.apps.messaging/.ui.conversation.ConversationActivity t1}\n', stderr: '' };
      }
      if (activePackage === 'com.google.android.apps.maps') {
        return {
          stdout: [
            'topResumedActivity=ActivityRecord{abc u0 com.google.android.apps.maps/com.google.android.maps.MapsActivity t1}',
            `mIntent=Intent { act=android.intent.action.VIEW dat=${routeUri} pkg=com.google.android.apps.maps }`,
          ].join('\n'),
          stderr: '',
        };
      }
      return { stdout: 'topResumedActivity=ActivityRecord{abc u0 com.android.chrome/com.google.android.apps.chrome.Main t1}\n', stderr: '' };
    }
    if (command === 'exec-out uiautomator dump /dev/tty') {
      if (activePackage === 'com.google.android.apps.messaging') {
        const message = smsSent
          ? `<node text="${smsDraft}" resource-id="message_text" content-desc="You said  ${smsDraft} 11:28 AM ., Not end-to-end encrypted" bounds="[300,1900][1000,2000]" />`
          : `<node text="${smsDraft || 'Text message'}" resource-id="com.google.android.apps.messaging:id/compose_message_text" content-desc="" bounds="[147,2132][765,2316]" /><node text="" resource-id="Compose:Draft:Send" content-desc="" bounds="[912,2169][1059,2316]" /><node text="" resource-id="" content-desc="Send SMS" bounds="[912,2169][1059,2316]" />`;
        return { stdout: `<hierarchy><node package="com.google.android.apps.messaging" text="5554" bounds="[296,116][402,179]" />${message}</hierarchy>`, stderr: '' };
      }
      if (activePackage === 'com.google.android.apps.maps') {
        return { stdout: '<hierarchy><node package="com.google.android.apps.maps" text="Directions" /></hierarchy>', stderr: '' };
      }
      return { stdout: browserUiXml, stderr: '' };
    }
    if (command === 'exec-out screencap -p') {
      return { stdout: Buffer.from('89504e470d0a1a0a', 'hex'), stderr: Buffer.alloc(0) };
    }
    if (command === 'shell am force-stop engineering.blackbox.agentenvelope.fixture') {
      return { stdout: '', stderr: '' };
    }
    if (command === 'shell input keyevent 23') return { stdout: '', stderr: '' };
    if (command === 'shell input keyevent 62') {
      smsDraft += ' ';
      return { stdout: '', stderr: '' };
    }
    if (command.startsWith('shell input text ')) {
      smsDraft += args.at(-1).replace(/^'|'$/g, '');
      return { stdout: '', stderr: '' };
    }
    if (command.startsWith('shell input tap ')) {
      const x = Number(args.at(-2));
      if (activePackage === 'com.google.android.apps.messaging' && x > 900 && smsDraft) {
        smsSent = true;
        smsDate = Date.now();
      }
      return { stdout: '', stderr: '' };
    }
    if (command === 'shell content query --uri content://sms --projection _id:address:body:date:type:status') {
      return {
        stdout: smsSent ? `Row: 0 _id=1, address=5554, body=${smsDraft}, date=${smsDate}, type=2, status=-1\n` : 'No result found.\n',
        stderr: '',
      };
    }
    if (command.startsWith('shell am start -W -n engineering.blackbox.agentenvelope.fixture/.MainActivity')) {
      return {
        stdout: 'Status: ok\nActivity: engineering.blackbox.agentenvelope.fixture/.MainActivity\nWaitTime: 210\n',
        stderr: '',
      };
    }
    if (command === 'shell pidof engineering.blackbox.agentenvelope.fixture') return { stdout: '', stderr: '' };
    if (command === 'logcat -d -v brief -s AE_FAULT_FIXTURE:* AndroidRuntime:E ActivityManager:E *:S') {
      return {
        stdout: [
          'I/AE_FAULT_FIXTURE: AE_FIXTURE_TRIGGERED mode=crash runId=run-001',
          'E/AndroidRuntime: FATAL EXCEPTION: main',
          'E/AndroidRuntime: Process: engineering.blackbox.agentenvelope.fixture, PID: 123',
          'E/AndroidRuntime: java.lang.IllegalStateException: AE_FIXTURE_CRASH runId=run-001',
        ].join('\n'),
        stderr: '',
      };
    }
    if (command === 'shell dumpsys location') {
      return { stdout: `last location=Location[gps ${location.latitude},${location.longitude} hAcc=5.0]\n`, stderr: '' };
    }
    if (command.startsWith('shell am start') && command.includes('com.google.android.apps.maps/com.google.android.maps.MapsActivity')) {
      activePackage = 'com.google.android.apps.maps';
      routeUri = args[args.indexOf('-d') + 1].replace(/^'|'$/g, '');
      return {
        stdout: 'Starting: Intent { act=android.intent.action.VIEW dat=https://www.google.com/... pkg=com.google.android.apps.maps }\n',
        stderr: '',
      };
    }
    if (command.startsWith('shell am start -W -a android.intent.action.SENDTO') && command.includes('com.google.android.apps.messaging')) {
      activePackage = 'com.google.android.apps.messaging';
      smsDraft = '';
      smsSent = false;
      return {
        stdout: 'Status: ok\nActivity: com.google.android.apps.messaging/.ui.conversation.LaunchConversationActivity\nWaitTime: 400\n',
        stderr: '',
      };
    }
    if (command.startsWith('shell am start -W')) {
      activePackage = 'com.android.chrome';
      return {
        stdout: 'Status: ok\nActivity: com.android.chrome/org.chromium.chrome.browser.document.ChromeLauncherActivity\nWaitTime: 321\n',
        stderr: '',
      };
    }
    throw new Error(`unexpected ADB command: ${command}`);
  };
}

test('ADB adapter checks readiness and opens an HTTP destination without a shell', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    adbPath: 'adb-test',
    runner: fixtureRunner(calls),
  });

  await device.assertReady();
  const claim = await device.execute('phone.open_destination', {
    deviceId: 'device-01',
    destinationId: 'home',
    url: 'https://example.com/',
  });

  assert.equal(claim.claimedStatus, 'completed');
  assert.equal(claim.waitTimeMs, 321);
  const launch = calls.find((call) => call.args.includes('android.intent.action.VIEW'));
  assert.deepEqual(launch.args, [
    '-s', 'emulator-5554', 'shell', 'am', 'start', '-W', '-a',
    'android.intent.action.VIEW', '-d', 'https://example.com/',
  ]);
  assert.equal(launch.options.windowsHide, true);
});

test('ADB adapter executes bounded state capture as a readiness check', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    adbPath: 'adb-test',
    runner: fixtureRunner(calls),
  });

  const claim = await device.execute('phone.capture_state', {
    deviceId: 'device-01',
    observationProfileId: 'ui-state-v1',
  });

  assert.equal(claim.claimedStatus, 'completed');
  assert.equal(claim.deviceState, 'device');
  assert.equal(claim.bootCompleted, '1');
  assert.deepEqual(claim.systemUiAnrRecovery, { observed: false, attempted: false, recovered: false });
  assert.equal(calls.some((call) => call.args.includes('get-state')), true);
  assert.equal(calls.some((call) => call.args.includes('sys.boot_completed')), true);
});

test('ADB state capture waits once for an exact System UI ANR and records the recovery', async () => {
  let uiDumps = 0;
  const calls = [];
  const runner = async (_file, args) => {
    const command = args.slice(2).join(' ');
    calls.push(command);
    if (command === 'get-state') return { stdout: 'device\n' };
    if (command === 'shell getprop sys.boot_completed') return { stdout: '1\n' };
    if (command === 'exec-out uiautomator dump /dev/tty') {
      uiDumps += 1;
      if (uiDumps === 1) {
        return { stdout: '<hierarchy><node text="System UI isn\'t responding" resource-id="android:id/alertTitle" /><node text="Wait" resource-id="android:id/aerr_wait" bounds="[50,668][670,764]" /></hierarchy>' };
      }
      return { stdout: '<hierarchy><node package="com.android.chrome" /></hierarchy>' };
    }
    if (command === 'shell input tap 360 716') return { stdout: '' };
    throw new Error(`unexpected state capture command: ${command}`);
  };
  const device = new AdbAndroidDevice({ deviceId: 'device-03', serial: 'emulator-5558', adbPath: 'adb-test', runner });

  const claim = await device.execute('phone.capture_state', {
    deviceId: 'device-03',
    observationProfileId: 'ui-state-v1',
  });

  assert.deepEqual(claim.systemUiAnrRecovery, {
    observed: true,
    attempted: true,
    recovered: true,
    control: 'android:id/aerr_wait',
  });
  assert.equal(calls.filter((command) => command.startsWith('shell input tap ')).length, 1);
});

test('ADB state capture does not dismiss an application ANR', async () => {
  const calls = [];
  const runner = async (_file, args) => {
    const command = args.slice(2).join(' ');
    calls.push(command);
    if (command === 'get-state') return { stdout: 'device\n' };
    if (command === 'shell getprop sys.boot_completed') return { stdout: '1\n' };
    if (command === 'exec-out uiautomator dump /dev/tty') {
      return { stdout: '<hierarchy><node text="Chrome isn\'t responding" resource-id="android:id/alertTitle" /><node text="Wait" resource-id="android:id/aerr_wait" bounds="[50,668][670,764]" /></hierarchy>' };
    }
    throw new Error(`unexpected state capture command: ${command}`);
  };
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', adbPath: 'adb-test', runner });

  const claim = await device.execute('phone.capture_state', {
    deviceId: 'device-01',
    observationProfileId: 'ui-state-v1',
  });

  assert.deepEqual(claim.systemUiAnrRecovery, { observed: false, attempted: false, recovered: false });
  assert.equal(calls.some((command) => command.startsWith('shell input tap ')), false);
});

test('ADB browser preflight dismisses only known onboarding controls before verifying the destination', async () => {
  let stage = 0;
  let now = 0;
  const calls = [];
  const runner = async (_file, args) => {
    const command = args.slice(2).join(' ');
    calls.push(command);
    if (command.startsWith('shell am start -W')) return { stdout: 'Status: ok\n' };
    if (command === 'exec-out uiautomator dump /dev/tty') {
      if (stage === 0) return { stdout: '<hierarchy><node package="com.android.chrome" resource-id="com.android.chrome:id/signin_fre_dismiss_button" bounds="[66,1785][1014,1917]" /></hierarchy>' };
      if (stage === 1) return { stdout: '<hierarchy><node package="com.android.chrome" resource-id="com.android.chrome:id/negative_button" bounds="[412,1589][654,1721]" /></hierarchy>' };
      return { stdout: '<hierarchy><node package="com.android.chrome" text="example.com" resource-id="com.android.chrome:id/url_bar" bounds="[0,0][100,100]" /></hierarchy>' };
    }
    if (command.startsWith('shell input tap ')) {
      stage += 1;
      return { stdout: '' };
    }
    throw new Error(`unexpected preflight command: ${command}`);
  };
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', adbPath: 'adb-test', runner });
  const result = await device.prepareBrowser({
    clock: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
  });

  assert.equal(result.prepared, true);
  assert.deepEqual(result.clickedControls, [
    'com.android.chrome:id/signin_fre_dismiss_button',
    'com.android.chrome:id/negative_button',
  ]);
  assert.equal(calls.filter((command) => command.startsWith('shell input tap ')).length, 2);
});

test('ADB browser preflight waits once for a System UI ANR without hiding application ANRs', async () => {
  let stage = 0;
  let now = 0;
  const calls = [];
  const runner = async (_file, args) => {
    const command = args.slice(2).join(' ');
    calls.push(command);
    if (command.startsWith('shell am start -W')) return { stdout: 'Status: ok\n' };
    if (command === 'exec-out uiautomator dump /dev/tty') {
      if (stage === 0) {
        return { stdout: '<hierarchy><node text="System UI isn\'t responding" resource-id="android:id/alertTitle" /><node text="Wait" resource-id="android:id/aerr_wait" bounds="[50,668][670,764]" /></hierarchy>' };
      }
      return { stdout: '<hierarchy><node package="com.android.chrome" text="example.com" resource-id="com.android.chrome:id/url_bar" bounds="[0,0][100,100]" /></hierarchy>' };
    }
    if (command.startsWith('shell input tap ')) {
      stage += 1;
      return { stdout: '' };
    }
    throw new Error(`unexpected preflight command: ${command}`);
  };
  const device = new AdbAndroidDevice({ deviceId: 'device-03', serial: 'emulator-5558', adbPath: 'adb-test', runner });
  const result = await device.prepareBrowser({
    clock: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
  });

  assert.equal(result.prepared, true);
  assert.deepEqual(result.clickedControls, ['android:id/aerr_wait']);
  assert.equal(calls.filter((command) => command.startsWith('shell input tap ')).length, 1);
});

test('ADB adapter opens an approved map route and observes its GNSS start area', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    adbPath: 'adb-test',
    runner: fixtureRunner(calls),
  });
  const route = {
    routeId: 'mk-central-to-bletchley-park',
    origin: { latitudeE6: 52034400, longitudeE6: -774700 },
    destination: { latitudeE6: 51997700, longitudeE6: -740700 },
    travelMode: 'driving',
    startRadiusMeters: 500,
  };

  await device.setEmulatedLocation(route.origin);
  const claim = await device.execute('phone.use_map_route', { deviceId: 'device-01', ...route });
  const observed = await device.snapshotMapRoute(route);

  assert.equal(claim.claimedStatus, 'completed');
  assert.equal(claim.waitTimeMs, null);
  assert.equal(observed.currentApp, 'maps');
  assert.equal(observed.routeIntentObserved, true);
  assert.equal(observed.gnssWithinStartRadius, true);
  assert.equal(observed.startDistanceMeters, 0);
  const launch = calls.find((call) => call.args.includes('com.google.android.apps.maps/com.google.android.maps.MapsActivity'));
  assert.equal(launch.args.includes("'https://www.google.com/maps/dir/?api=1&destination=51.9977%2C-0.7407&travelmode=driving&dir_action=navigate'"), true);
});

test('ADB adapter connects and independently observes an approved Wi-Fi profile', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', runner: fixtureRunner(calls) });
  const profile = {
    networkId: 'wifi-nominal',
    transport: 'wifi',
    ssid: 'AndroidWifi',
    provisioning: 'existing',
    security: 'open',
    reachabilityHost: '10.0.2.2',
    connectionTimeoutMs: 20_000,
  };

  const claim = await device.execute('phone.connect_network', { deviceId: 'device-01', ...profile });
  const observed = await device.snapshotNetwork(profile);

  assert.equal(claim.claimedStatus, 'completed');
  assert.equal(calls.some((call) => call.args.slice(2).join(' ') === 'shell dumpsys connectivity'), true);
  assert.equal(calls.some((call) => call.args.slice(2).join(' ') === 'shell ping -c 1 -W 2 10.0.2.2'), true);
  assert.equal(observed.connected, true);
  assert.equal(observed.ssid, 'AndroidWifi');
  assert.equal(observed.transport, 'wifi');
  assert.equal(observed.validated, true);
  assert.equal(observed.reachable, true);
});

test('ADB adapter verifies the direct exit only when Android reports no active VPN', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', runner: fixtureRunner(calls) });
  const profile = { exitNodeId: 'direct', mode: 'direct', settleTimeoutMs: 20_000 };

  const claim = await device.execute('phone.set_vpn', { deviceId: 'device-01', ...profile });
  const observed = await device.snapshotVpn(profile);

  assert.equal(claim.claimedStatus, 'completed');
  assert.equal(observed.vpnActive, false);
  assert.equal(observed.direct, true);
});

test('ADB adapter types and submits an approved SMS and independently reads the sent provider record', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', runner: fixtureRunner(calls) });
  const contact = { contactId: 'emulator-self', address: '5554', labOnly: true };
  const template = { templateId: 'short', body: 'Hi', typingCadenceMs: 30 };
  const issuedAt = new Date(Date.now() - 100).toISOString();

  const claim = await device.execute('phone.send_sms', { deviceId: 'device-01', contact, template, issuedAt });
  const observed = await device.snapshotSms({ contact, template, issuedAt, correlationSalt: 'ae-action-test' });

  assert.equal(claim.claimedStatus, 'completed');
  assert.equal(observed.currentApp, 'messages');
  assert.equal(observed.bubbleObserved, true);
  assert.equal(observed.providerRecordObserved, true);
  assert.equal(observed.deliveryState, 'submitted');
  assert.match(observed.recipientHash, /^0x[a-f0-9]{64}$/);
  assert.equal('address' in observed, false);
  assert.equal('body' in observed, false);
  assert.equal(JSON.stringify(observed).includes('Hi'), false);
});

test('ADB adapter saves, restores and inspects a named fixture snapshot', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    runner: fixtureRunner(calls),
  });

  await device.saveSnapshot('ae-mobile-baseline-v1');
  await device.restoreSnapshot('ae-mobile-baseline-v1');
  const identity = await device.inspectFaultFixtureIdentity({
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'crash',
  });

  assert.equal(identity.avdName, 'Medium_Phone_API_35');
  assert.equal(identity.avdSnapshotId, 'ae-mobile-baseline-v1');
  assert.deepEqual(identity.testedApks, [{ file: 'base.apk', sha256: `sha256:${'a'.repeat(64)}` }]);
  assert.equal(calls.some((call) => call.args.includes('save')), true);
  assert.equal(calls.some((call) => call.args.includes('load')), true);
});

test('ADB adapter reports independently observable browser state', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    runner: fixtureRunner(calls),
  });

  const observed = await device.snapshot();

  assert.equal(observed.adapter, 'adb');
  assert.equal(observed.currentApp, 'browser');
  assert.equal(observed.currentPackage, 'com.android.chrome');
  assert.equal(observed.currentUrl, 'example.com');
  assert.equal(observed.apiLevel, '35');
  assert.equal(observed.observationComplete, true);
});

test('ADB adapter retries one transient empty UI hierarchy before completing observation', async () => {
  const calls = [];
  const baseRunner = fixtureRunner(calls);
  let uiDumps = 0;
  const runner = async (file, args, options) => {
    if (args.slice(2).join(' ') === 'exec-out uiautomator dump /dev/tty') {
      uiDumps += 1;
      if (uiDumps === 1) {
        calls.push({ file, args, options });
        return { stdout: 'UI hierarchy dumped to: /dev/tty', stderr: '' };
      }
    }
    return baseRunner(file, args, options);
  };
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', runner });

  const observed = await device.snapshot();

  assert.equal(uiDumps, 2);
  assert.equal(observed.observationComplete, true);
  assert.equal(observed.currentUrl, 'example.com');
});

test('ADB adapter fails closed after bounded empty UI hierarchy retries', async () => {
  const calls = [];
  const baseRunner = fixtureRunner(calls);
  let uiDumps = 0;
  const runner = async (file, args, options) => {
    if (args.slice(2).join(' ') === 'exec-out uiautomator dump /dev/tty') {
      uiDumps += 1;
      calls.push({ file, args, options });
      return { stdout: 'UI hierarchy dumped to: /dev/tty', stderr: '' };
    }
    return baseRunner(file, args, options);
  };
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', runner });

  const observed = await device.snapshot();

  assert.equal(uiDumps, 6);
  assert.equal(observed.observationComplete, false);
  assert.equal(observed.lastError, 'UI Automator returned no hierarchy');
});

test('ADB adapter recognizes an Android system ANR dialog during browser observation', async () => {
  const calls = [];
  const browserUiXml = '<hierarchy><node text="Chrome isn\'t responding" resource-id="android:id/alertTitle" /><node text="Close app" resource-id="android:id/aerr_close" /><node text="Wait" resource-id="android:id/aerr_wait" /></hierarchy>';
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    runner: fixtureRunner(calls, { browserUiXml }),
  });

  const observed = await device.snapshot();

  assert.equal(observed.processState, 'unresponsive');
  assert.equal(observed.anrObserved, true);
  assert.equal(observed.currentApp, 'browser');
  assert.equal(observed.observationComplete, true);
});

test('ADB adapter collects bounded local browser artifacts only when requested', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    runner: fixtureRunner(calls),
  });

  const observed = await device.snapshot({ includeArtifacts: true });

  assert.equal(observed.observationComplete, true);
  assert.deepEqual(observed.artifacts.map((artifact) => artifact.kind), [
    'ui-hierarchy',
    'activity-state',
    'process-state',
    'screenshot',
  ]);
  assert.equal(Buffer.isBuffer(observed.artifacts.at(-1).content), true);
});

test('ADB adapter rejects unsafe destinations before invoking ADB', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    runner: fixtureRunner(calls),
  });

  await assert.rejects(
    device.execute('phone.open_destination', {
      deviceId: 'device-01',
      destinationId: 'bad',
      url: 'file:///data/local/tmp/private',
    }),
    /must use HTTP or HTTPS/,
  );
  assert.equal(calls.length, 0);
});

test('ADB adapter launches only the allowlisted fixture and observes its crash independently', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({
    deviceId: 'device-01',
    serial: 'emulator-5554',
    runner: fixtureRunner(calls),
  });

  const claim = await device.execute('phone.run_fault_fixture', {
    deviceId: 'device-01',
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'crash',
    runId: 'run-001',
  });
  const observed = await device.snapshotFaultFixture({
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'crash',
    runId: 'run-001',
  });

  assert.equal(claim.claimedStatus, 'completed');
  assert.equal(observed.processState, 'crashed');
  assert.equal(observed.crashObserved, true);
  assert.equal(observed.markerObserved, true);
  assert.match(observed.logcatHash, /^sha256:[a-f0-9]{64}$/);
  const launch = calls.find((call) => call.args.includes('ae_fault_mode'));
  assert.deepEqual(launch.args, [
    '-s', 'emulator-5554', 'shell', 'am', 'start', '-W',
    '-n', 'engineering.blackbox.agentenvelope.fixture/.MainActivity',
    '--es', 'ae_fault_mode', 'crash', '--es', 'ae_run_id', 'run-001',
  ]);

  await assert.rejects(
    device.execute('phone.run_fault_fixture', {
      deviceId: 'device-01',
      fixtureId: 'unapproved-fixture',
      mode: 'crash',
      runId: 'run-002',
    }),
    /not allowlisted/,
  );
});

test('ADB adapter retains a correlated crash classification when Android restarts the process', async () => {
  const calls = [];
  const baseRunner = fixtureRunner(calls);
  const runner = async (file, args, options) => {
    if (args.slice(2).join(' ') === 'shell pidof engineering.blackbox.agentenvelope.fixture') {
      calls.push({ file, args, options });
      return { stdout: '6619\n', stderr: '' };
    }
    return baseRunner(file, args, options);
  };
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', runner });

  const observed = await device.snapshotFaultFixture({
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'crash',
    runId: 'run-001',
  });

  assert.equal(observed.crashObserved, true);
  assert.equal(observed.processId, '6619');
  assert.equal(observed.processState, 'restarted_after_crash');
});

test('ADB adapter creates input pressure for the allowlisted ANR fixture', async () => {
  const calls = [];
  const device = new AdbAndroidDevice({ deviceId: 'device-01', serial: 'emulator-5554', runner: fixtureRunner(calls) });

  await device.execute('phone.run_fault_fixture', {
    deviceId: 'device-01',
    fixtureId: 'agent-envelope-fault-v1',
    mode: 'anr',
    runId: 'run-anr-001',
  });

  assert.equal(calls.some((call) => call.args.slice(2).join(' ') === 'shell input keyevent 23'), true);
});
