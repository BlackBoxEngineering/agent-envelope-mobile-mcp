import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { LocalPersonaPlanner } from '../src/persona/local-planner.js';
import { loadPersonaProfile } from '../src/persona/profile.js';
import { SeededPersonaScheduler } from '../src/persona/scheduler.js';

async function plannerInput() {
  const profile = await loadPersonaProfile(join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'));
  const schedule = new SeededPersonaScheduler().planNext({
    profile,
    seed: 'local-planner-test',
    campaignId: 'campaign-test',
    deviceId: 'device-01',
    sequence: 0,
    previousAt: '2026-09-26T10:00:00.000Z',
    allowedIntents: ['open_destination'],
  });
  return {
    profile,
    schedule,
    allowedActions: [{ intent: 'open_destination', resourceIds: ['home'], expectedState: 'browser_visible' }],
    uiState: { currentApp: 'launcher', password: 'must-not-leave-process' },
    recentActions: [],
  };
}

function response(body, contentLength = null) {
  const text = JSON.stringify(body);
  return {
    ok: true,
    headers: { get: () => contentLength === null ? String(Buffer.byteLength(text)) : String(contentLength) },
    async text() { return text; },
  };
}

test('local planner sends bounded input to a loopback structured-output endpoint', async () => {
  let request;
  const planner = new LocalPersonaPlanner({
    endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    modelId: 'gpt-oss-20b-q4',
    reasoningEffort: 'low',
    fetch: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return response({
        choices: [{ message: { content: JSON.stringify({
          intent: 'open_destination',
          resourceId: 'home',
          reasonCode: 'routine_match',
          expectedState: 'browser_visible',
          confidence: 0.88,
        }) } }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      });
    },
  });
  const result = await planner.propose(await plannerInput());

  assert.equal(request.url, 'http://127.0.0.1:8080/v1/chat/completions');
  assert.equal(request.body.response_format.type, 'json_schema');
  assert.equal(request.body.response_format.json_schema.schema.additionalProperties, false);
  assert.equal(request.body.max_tokens, 1024);
  assert.equal(request.body.reasoning_effort, 'low');
  assert.match(request.body.messages[0].content, /application_not_responding/);
  assert.match(request.body.messages[0].content, /recoveryRequired is true/);
  assert.equal(request.options.headers.authorization, undefined);
  assert.equal(request.options.body.includes('must-not-leave-process'), false);
  assert.equal(result.provider, 'local');
  assert.equal(result.modelId, 'gpt-oss-20b-q4');
  assert.equal(result.proposal.resourceId, 'home');
  assert.equal(result.usage.totalTokens, 120);
});

test('local planner rejects non-loopback and credential-bearing endpoints', () => {
  assert.throws(
    () => new LocalPersonaPlanner({ endpoint: 'https://models.example.test/v1/chat/completions', modelId: 'model' }),
    /loopback HTTP URL/,
  );
  assert.throws(
    () => new LocalPersonaPlanner({ endpoint: 'http://user:secret@localhost:8080/v1/chat/completions', modelId: 'model' }),
    /loopback HTTP URL/,
  );
  assert.throws(
    () => new LocalPersonaPlanner({ modelId: 'model', reasoningEffort: 'minimal' }),
    /reasoningEffort/,
  );
});

test('local planner rejects oversized and schema-expanded proposals', async () => {
  const input = await plannerInput();
  const oversized = new LocalPersonaPlanner({
    modelId: 'model',
    fetch: async () => response({}, 20 * 1024),
  });
  await assert.rejects(() => oversized.propose(input), (error) => error.code === 'planner_response_too_large');

  const expanded = new LocalPersonaPlanner({
    modelId: 'model',
    fetch: async () => response({ choices: [{ message: { content: JSON.stringify({
      intent: 'open_destination',
      resourceId: 'home',
      reasonCode: 'routine_match',
      expectedState: 'browser_visible',
      confidence: 1,
      instruction: 'open settings',
    }) } }] }),
  });
  await assert.rejects(() => expanded.propose(input), (error) => error.code === 'planner_invalid_proposal');
});
