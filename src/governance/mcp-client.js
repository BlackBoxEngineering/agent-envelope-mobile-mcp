import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer as createAgentEnvelopeServer } from 'agent-envelope-mcp';

export class AgentEnvelopeMcpGovernanceClient {
  constructor({ client, close } = {}) {
    if (!client || typeof client.callTool !== 'function') throw new Error('an initialized MCP client is required');
    this.client = client;
    this.closeTransport = close;
  }

  static async createEmbedded() {
    const server = createAgentEnvelopeServer();
    const client = new Client({ name: 'agent-envelope-mobile-governance', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return new AgentEnvelopeMcpGovernanceClient({
      client,
      close: async () => {
        await client.close();
        await server.close();
      },
    });
  }

  static async createRemote({ serverUrl, apiKey }) {
    if (!serverUrl?.trim()) throw new Error('AgentEnvelope MCP server URL is required');
    if (!apiKey?.trim()) throw new Error('AgentEnvelope MCP bearer token is required');
    const url = new URL(serverUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('AgentEnvelope MCP server URL must use HTTP or HTTPS');
    const client = new Client({ name: 'agent-envelope-mobile-governance', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${apiKey.trim()}` } },
    });
    await client.connect(transport);
    return new AgentEnvelopeMcpGovernanceClient({ client, close: () => client.close() });
  }

  mint({ delegate, request }) {
    return this.#call('ae_mint', { delegate, request });
  }

  registerDelegated({ record, request, delegateId }) {
    return this.#call('ae_register_delegated_action', { record, request, delegateId });
  }

  verifyAction(input) {
    return this.#call('ae_verify_action', input);
  }

  async close() {
    await this.closeTransport?.();
  }

  async #call(name, args) {
    const result = await this.client.callTool({ name, arguments: args });
    const body = result.structuredContent;
    if (result.isError) {
      const message = body?.message
        ?? body?.error
        ?? result.content?.find((item) => item.type === 'text')?.text
        ?? `AgentEnvelope MCP tool ${name} failed`;
      const error = new Error(message);
      error.code = body?.code ?? 'agent_envelope_mcp_denied';
      error.body = body;
      throw error;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(`AgentEnvelope MCP tool ${name} returned no structured result`);
    }
    return body;
  }
}
