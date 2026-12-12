import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { contentHash } from 'agent-envelope-sdk';

import { createDemoRuntime } from '../src/demo-runtime.js';
import { CapabilityVerifyingExecutor } from '../src/device/capability-executor.js';
import { FileConsumptionStore } from '../src/device/consumption-store.js';
import { ExecutionDeniedError } from '../src/errors.js';

test('file consumption store denies replay after executor restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-mobile-consumption-'));
  const checkedDirectory = resolve(directory);
  assert.ok(checkedDirectory.startsWith(resolve(tmpdir())));
  try {
    const { authority, device } = createDemoRuntime();
    const operation = 'phone.open_destination';
    const resources = ['device:device-01', 'destination:home'];
    const executionArguments = {
      deviceId: 'device-01',
      destinationId: 'home',
      url: 'https://example.test/',
    };
    const packet = await authority.admit({
      deviceId: 'device-01',
      operation,
      resources,
      argumentsHash: contentHash(executionArguments),
      evidenceProfileId: 'browser-open-v1',
    });
    const path = join(checkedDirectory, 'consumption.jsonl');
    const firstExecutor = new CapabilityVerifyingExecutor({
      device,
      consumptionStore: new FileConsumptionStore({ path }),
    });
    await firstExecutor.execute({ packet, operation, resources, executionArguments });

    const restartedExecutor = new CapabilityVerifyingExecutor({
      device,
      consumptionStore: new FileConsumptionStore({ path }),
    });
    await assert.rejects(
      restartedExecutor.execute({ packet, operation, resources, executionArguments }),
      (error) => error instanceof ExecutionDeniedError && error.code === 'capability_replayed',
    );
  } finally {
    await rm(checkedDirectory, { recursive: true, force: true });
  }
});
