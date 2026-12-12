import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);

test('local concurrency trial reports planner-only virtual-device evidence', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ae-local-concurrency-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let requestCount = 0;
  let inFlight = 0;
  let maximumInFlight = 0;
  const server = createServer(async (request, response) => {
    assert.equal(request.url, '/v1/chat/completions');
    requestCount += 1;
    inFlight += 1;
    maximumInFlight = Math.max(maximumInFlight, inFlight);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const input = JSON.parse(body.messages[1].content);
    const action = input.allowedActions[0];
    await new Promise((resolve) => setTimeout(resolve, 10));
    const payload = JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        intent: action.intent,
        resourceId: action.resourceIds[0],
        reasonCode: input.schedule.interrupted ? 'resume_interrupted_task' : 'routine_match',
        expectedState: action.expectedState,
        confidence: 1,
      }) } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    });
    response.setHeader('content-type', 'application/json');
    response.setHeader('content-length', Buffer.byteLength(payload));
    response.end(payload);
    inFlight -= 1;
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const { stdout } = await execFileAsync(process.execPath, ['examples/local-persona-concurrency.js'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      AE_LOCAL_AI_MODEL: 'test-model:4b',
      AE_LOCAL_AI_URL: `http://127.0.0.1:${address.port}/v1/chat/completions`,
      AE_LOCAL_AI_TIMEOUT_MS: '30000',
      AE_LOCAL_EVALUATION_CORPUS: join(process.cwd(), 'config', 'evaluation', 'android-recorded-ui-v1.json'),
      AE_LOCAL_CONCURRENT_DEVICES: '4',
      AE_LOCAL_CONCURRENCY_ROUNDS: '2',
      AE_LOCAL_SERVER_PARALLELISM: '4',
      AE_LOCAL_CONCURRENCY_REPORT_DIR: directory,
    },
  });
  const result = JSON.parse(stdout);

  assert.equal(result.executionMode, 'planner_only_virtual_devices');
  assert.equal(result.androidExecution, false);
  assert.equal(result.governanceExecution, false);
  assert.equal(result.deviceCount, 4);
  assert.equal(result.declaredServerParallelism, 4);
  assert.equal(result.requestCount, 8);
  assert.equal(result.localResponseCount, 8);
  assert.equal(result.fallbackCount, 0);
  assert.equal(result.correctSelectionCount, 8);
  assert.equal(result.policyConstrainedCount, 8);
  assert.equal(result.semanticDecisionCount, 0);
  assert.equal(requestCount, 8);
  assert.equal(maximumInFlight, 4);
  assert.equal(JSON.parse(await readFile(result.reportPath, 'utf8')).trialId, result.trialId);
});
