import assert from 'node:assert/strict';
import test from 'node:test';

import { validateSmsContact, validateSmsTemplate } from '../src/device/sms-profile.js';

test('SMS contacts require an opaque id, numeric lab address and explicit lab scope', () => {
  assert.deepEqual(validateSmsContact({ address: '5554', labOnly: true }, 'emulator-self'), {
    contactId: 'emulator-self', address: '5554', labOnly: true,
  });
  assert.throws(() => validateSmsContact({ address: '+447700900001', labOnly: false }, 'external'), /labOnly/);
  assert.throws(() => validateSmsContact({ address: '5554', labOnly: true, apiKey: 'forbidden' }, 'bad'), /field is not allowed/);
});

test('SMS templates are bounded and carry a human typing cadence', () => {
  assert.deepEqual(validateSmsTemplate({ body: 'Routine check in.', typingCadenceMs: 90 }, 'routine'), {
    templateId: 'routine', body: 'Routine check in.', typingCadenceMs: 90,
  });
  assert.throws(() => validateSmsTemplate({ body: 'x'.repeat(161) }, 'long'), /1 to 160/);
  assert.throws(() => validateSmsTemplate({ body: 'Hello', typingCadenceMs: 1 }, 'fast'), /between 30 and 500/);
});
