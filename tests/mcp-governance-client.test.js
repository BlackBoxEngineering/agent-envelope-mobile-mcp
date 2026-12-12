import assert from 'node:assert/strict';
import test from 'node:test';
import { startHttp } from 'agent-envelope-mcp';

import { AgentEnvelopeMcpGovernanceClient } from '../src/governance/mcp-client.js';

test('governance operations are delegated to AgentEnvelope MCP tools', async () => {
  const calls = [];
  const client = new AgentEnvelopeMcpGovernanceClient({
    client: {
      async callTool(input) {
        calls.push(input);
        return { structuredContent: { valid: true, tool: input.name } };
      },
    },
  });

  await client.mint({ delegate: { delegateId: 'd1' }, request: { requestId: 'r1' } });
  await client.registerDelegated({ record: { recordId: 'a1' }, request: { requestId: 'r1' }, delegateId: 'd1' });
  await client.verifyAction({ agentId: 'mobile:device-01:0', actionIndex: 0 });

  assert.deepEqual(calls.map((call) => call.name), [
    'ae_mint',
    'ae_register_delegated_action',
    'ae_verify_action',
  ]);
  assert.equal(calls[0].arguments.delegate.delegateId, 'd1');
  assert.equal(calls[1].arguments.record.recordId, 'a1');
  assert.equal(calls[2].arguments.actionIndex, 0);
});

test('an AgentEnvelope MCP denial becomes a governance error', async () => {
  const client = new AgentEnvelopeMcpGovernanceClient({
    client: {
      async callTool() {
        return {
          isError: true,
          content: [{ type: 'text', text: 'delegate legitimacy is suspended' }],
          structuredContent: { code: 'legitimacy_inactive', message: 'delegate legitimacy is suspended' },
        };
      },
    },
  });

  await assert.rejects(
    client.mint({ delegate: {}, request: {} }),
    (error) => error.code === 'legitimacy_inactive' && error.body.message === 'delegate legitimacy is suspended',
  );
});

test('the embedded client connects to the imported AgentEnvelope MCP server', async () => {
  const governance = await AgentEnvelopeMcpGovernanceClient.createEmbedded();
  try {
    const tools = await governance.client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    assert.ok(names.includes('ae_mint'));
    assert.ok(names.includes('ae_register_delegated_action'));
    assert.ok(names.includes('ae_verify_action'));
  } finally {
    await governance.close();
  }
});

test('the remote client connects to AgentEnvelope MCP over Streamable HTTP', async () => {
  const server = await startHttp({ port: 0, host: '127.0.0.1', path: '/mcp' });
  const address = server.address();
  assert.equal(typeof address, 'object');
  const governance = await AgentEnvelopeMcpGovernanceClient.createRemote({
    serverUrl: `http://127.0.0.1:${address.port}/mcp`,
    apiKey: 'test-api-key',
  });
  try {
    const tools = await governance.client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    assert.ok(names.includes('ae_mint'));
    assert.ok(names.includes('ae_register_delegated_action'));
    assert.ok(names.includes('ae_verify_action'));
  } finally {
    await governance.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
