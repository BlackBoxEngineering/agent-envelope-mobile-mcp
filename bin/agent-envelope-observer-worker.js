#!/usr/bin/env node

import { readFile } from 'node:fs/promises';

import { AdbAndroidDevice } from '../src/device/adb-android.js';
import { FileEvidenceStore } from '../src/evidence/file-store.js';
import { IndependentObserver } from '../src/observer.js';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function start() {
  if (typeof process.send !== 'function') throw new Error('observer worker requires a parent IPC channel');
  const observerKeyFile = required('AE_OBSERVER_KEY_FILE');
  let seedHex = (await readFile(observerKeyFile, 'utf8')).trim();
  const device = new AdbAndroidDevice({
    deviceId: required('AE_DEVICE_ID'),
    serial: required('AE_ANDROID_SERIAL'),
    adbPath: required('AE_ADB_PATH'),
    avdSnapshotId: process.env.AE_AVD_SNAPSHOT_ID?.trim() || null,
  });
  await device.assertReady();
  const observer = new IndependentObserver({
    observerId: required('AE_OBSERVER_ID'),
    seedHex,
    evidenceStore: new FileEvidenceStore({ rootDirectory: required('AE_EVIDENCE_DIR') }),
  });
  seedHex = '';
  process.send({ type: 'ready' });
  process.on('disconnect', () => process.exit(0));
  process.on('message', async (message) => {
    if (message?.type !== 'request' || !Number.isSafeInteger(message.id)) return;
    try {
      if (!['observeOpenDestination', 'observeCaptureState', 'observeMapRoute', 'observeNetwork', 'observeVpn', 'observeSms', 'observeFaultFixture'].includes(message.method)) {
        throw new Error('observer method is not allowlisted');
      }
      const result = await observer[message.method]({ device, ...message.payload });
      process.send({ type: 'response', id: message.id, ok: true, result });
    } catch (error) {
      process.send({
        type: 'response',
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : 'observer request failed',
      });
    }
  });
}

start().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'observer worker failed'}\n`);
  process.exitCode = 1;
});
