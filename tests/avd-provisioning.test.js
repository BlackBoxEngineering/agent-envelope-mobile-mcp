import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyFleetAvdProvisioning,
  parseSourceAvdMetadata,
  planFleetAvdProvisioning,
  resolveAvdManagerInvocation,
} from '../src/fleet/avd-provisioning.js';
import { resolveEmulatorPath } from '../src/device/emulator-config.js';

const fleetConfig = {
  type: 'agentenvelope.mobileEmulatorFleet',
  version: 1,
  devices: [
    {
      deviceId: 'device-01', avdName: 'Medium_Phone_API_35', serial: 'emulator-5554', snapshotId: null,
      readOnly: false, personaId: 'routine-commuter-v1', deviceProfileId: 'android-api-35-medium',
    },
    {
      deviceId: 'device-02', avdName: 'Pixel_3a', serial: 'emulator-5556', snapshotId: null,
      readOnly: false, personaId: 'field-worker-v1', deviceProfileId: 'android-api-36-pixel-3a',
    },
    {
      deviceId: 'device-03', avdName: 'Small_Phone', serial: 'emulator-5558', snapshotId: null,
      readOnly: false, personaId: 'social-user-v1', deviceProfileId: 'android-api-36-small',
    },
  ],
};

const source = {
  avdName: 'Medium_Phone_API_35',
  target: 'android-35',
  packageId: 'system-images;android-35;google_apis_playstore;x86_64',
  deviceName: 'medium_phone',
  displayName: 'Medium Phone API 35',
};

const personaIds = [
  'routine-commuter-v1',
  'field-worker-v1',
  'social-user-v1',
  'low-engagement-user-v1',
  'accessibility-slow-input-v1',
];

test('emulator path resolver honours the explicit provisioning path', () => {
  const previous = process.env.AE_EMULATOR_PATH;
  process.env.AE_EMULATOR_PATH = 'C:\\Android\\emulator.exe';
  try {
    assert.equal(resolveEmulatorPath(), 'C:\\Android\\emulator.exe');
  } finally {
    if (previous === undefined) delete process.env.AE_EMULATOR_PATH;
    else process.env.AE_EMULATOR_PATH = previous;
  }
});

test('Windows avdmanager batches are invoked through Java without a command shell', () => {
  const invocation = resolveAvdManagerInvocation(
    'C:\\Android SDK\\cmdline-tools\\latest\\bin\\avdmanager.bat',
    ['create', 'avd', '--name', 'AgentEnvelope_Mobile_04'],
    { platform: 'win32', javaHome: 'C:\\Java' },
  );
  assert.equal(invocation.file, 'C:\\Java\\bin\\java.exe');
  assert.equal(invocation.args.includes('com.android.sdklib.tool.AvdManagerCli'), true);
  assert.deepEqual(invocation.args.slice(-4), ['create', 'avd', '--name', 'AgentEnvelope_Mobile_04']);
  assert.equal(invocation.requiredClasspath, 'C:\\Android SDK\\cmdline-tools\\latest\\lib\\avdmanager-classpath.jar');
});

test('source AVD metadata derives a bounded avdmanager package without shell text', () => {
  assert.deepEqual(parseSourceAvdMetadata({
    avdName: 'Medium_Phone_API_35',
    pointerSource: 'target=android-35\n',
    configSource: [
      'AvdId=Medium_Phone_API_35',
      'avd.ini.displayname=Medium Phone API 35',
      'hw.device.name=medium_phone',
      'image.sysdir.1=system-images\\android-35\\google_apis_playstore\\x86_64\\',
    ].join('\n'),
  }), source);

  assert.throws(() => parseSourceAvdMetadata({
    avdName: 'Medium_Phone_API_35',
    pointerSource: 'target=android-35\n',
    configSource: 'AvdId=Medium_Phone_API_35\nhw.device.name=medium_phone\nimage.sysdir.1=..\\unsafe',
  }), /system image directory is invalid/);
});

test('provisioning plan extends the real three-device shape with distinct identities and fixed ports', () => {
  const plan = planFleetAvdProvisioning({
    fleetConfig,
    source,
    installedAvds: ['Medium_Phone_API_35', 'Pixel_3a', 'Small_Phone'],
    targetCount: 5,
    personaIds,
  });

  assert.equal(plan.mode, 'dry-run');
  assert.deepEqual(plan.tasks.map((task) => task.avdName), ['AgentEnvelope_Mobile_04', 'AgentEnvelope_Mobile_05']);
  assert.deepEqual(plan.fleetConfig.devices.slice(3), [
    {
      deviceId: 'device-04', avdName: 'AgentEnvelope_Mobile_04', serial: 'emulator-5560', snapshotId: null,
      readOnly: false, personaId: 'low-engagement-user-v1', deviceProfileId: 'android-api-35-medium',
    },
    {
      deviceId: 'device-05', avdName: 'AgentEnvelope_Mobile_05', serial: 'emulator-5562', snapshotId: null,
      readOnly: false, personaId: 'accessibility-slow-input-v1', deviceProfileId: 'android-api-35-medium',
    },
  ]);
});

test('provisioning plan reaches the twenty-device boundary without identity or port collisions', () => {
  const fiveDeviceFleet = planFleetAvdProvisioning({
    fleetConfig,
    source,
    installedAvds: ['Medium_Phone_API_35', 'Pixel_3a', 'Small_Phone'],
    targetCount: 5,
    personaIds,
  }).fleetConfig;
  const plan = planFleetAvdProvisioning({
    fleetConfig: fiveDeviceFleet,
    source,
    installedAvds: fiveDeviceFleet.devices.map((device) => device.avdName),
    targetCount: 20,
    personaIds,
  });

  assert.equal(plan.tasks.length, 15);
  assert.equal(plan.fleetConfig.devices.length, 20);
  assert.deepEqual(plan.tasks.map((task) => task.avdName), Array.from(
    { length: 15 },
    (_, index) => `AgentEnvelope_Mobile_${String(index + 6).padStart(2, '0')}`,
  ));
  assert.equal(plan.fleetConfig.devices.at(-1).serial, 'emulator-5592');
  assert.equal(new Set(plan.fleetConfig.devices.map((device) => device.deviceId)).size, 20);
  assert.equal(new Set(plan.fleetConfig.devices.map((device) => device.serial)).size, 20);
  assert.equal(new Set(plan.fleetConfig.devices.map((device) => device.avdName)).size, 20);
  assert.deepEqual(
    plan.fleetConfig.devices.slice(5).map((device) => device.personaId),
    [...personaIds, ...personaIds, ...personaIds],
  );
});

test('provisioning plan refuses existing target AVDs before any mutation', () => {
  assert.throws(() => planFleetAvdProvisioning({
    fleetConfig,
    source,
    installedAvds: ['Medium_Phone_API_35', 'Pixel_3a', 'Small_Phone', 'AgentEnvelope_Mobile_04'],
    targetCount: 5,
    personaIds,
  }), /planned AVD already exists/);
});

test('apply requires avdmanager and executes only tasks from a validated dry-run plan', async () => {
  const plan = planFleetAvdProvisioning({
    fleetConfig,
    source,
    installedAvds: ['Medium_Phone_API_35', 'Pixel_3a', 'Small_Phone'],
    targetCount: 4,
    personaIds,
  });
  await assert.rejects(applyFleetAvdProvisioning({ plan, avdManagerPath: '' }), /avdmanager path is required/);
  const calls = [];
  const applied = await applyFleetAvdProvisioning({
    plan,
    avdManagerPath: 'avdmanager.bat',
    createAvd: async (path, task) => {
      calls.push({ path, task });
      return { avdName: task.avdName };
    },
  });
  assert.equal(applied.mode, 'applied');
  assert.deepEqual(calls.map((call) => call.task.avdName), ['AgentEnvelope_Mobile_04']);
});
