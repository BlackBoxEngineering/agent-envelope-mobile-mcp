import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;

function toolError(error) {
  return {
    content: [{ type: 'text', text: error instanceof Error ? error.message : 'Mobile action failed.' }],
    structuredContent: {
      admitted: false,
      code: error?.code ?? 'mobile_action_failed',
      message: error instanceof Error ? error.message : 'Mobile action failed.',
    },
    isError: true,
  };
}

export function createMobileMcpServer({ gateway }) {
  const server = new McpServer({ name: 'agent-envelope-mobile-mcp', version: '0.1.0' });
  server.registerTool(
    'phone_open_destination',
    {
      title: 'Open approved browser destination',
      description: 'Open an allowlisted browser destination on one assigned mobile device. AgentEnvelope admission, private execution and independent observation are one trusted gateway operation.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        deviceId: z.string().regex(SAFE_ID).describe('Assigned emulator or phone identifier'),
        destinationId: z.string().regex(SAFE_ID).describe('Opaque allowlisted destination identifier'),
      },
    },
    async (input) => {
      try {
        const result = await gateway.openDestination(input);
        return {
          content: [{ type: 'text', text: result.passed ? 'Observed the approved destination successfully.' : `Finding created: ${result.finding.findingId}` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );
  server.registerTool(
    'phone_capture_state',
    {
      title: 'Capture approved device state',
      description: 'Capture a bounded state summary and independently signed evidence from one assigned mobile device using an allowlisted observation profile.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        deviceId: z.string().regex(SAFE_ID).describe('Assigned emulator or phone identifier'),
        observationProfileId: z.string().regex(SAFE_ID).describe('Opaque allowlisted observation profile identifier'),
      },
    },
    async (input) => {
      try {
        const result = await gateway.captureState(input);
        return {
          content: [{ type: 'text', text: result.passed ? 'Captured the approved device state successfully.' : `Finding created: ${result.finding.findingId}` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );
  server.registerTool(
    'phone_use_map_route',
    {
      title: 'Use approved map route',
      description: 'Open an allowlisted route in the approved maps application and independently verify the route intent, foreground app and assigned GNSS start area.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        deviceId: z.string().regex(SAFE_ID).describe('Assigned emulator or phone identifier'),
        routeId: z.string().regex(SAFE_ID).describe('Opaque allowlisted route identifier'),
      },
    },
    async (input) => {
      try {
        const result = await gateway.useMapRoute(input);
        return {
          content: [{ type: 'text', text: result.passed ? 'Observed the approved map route successfully.' : `Finding created: ${result.finding.findingId}` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );
  server.registerTool(
    'phone_connect_network',
    {
      title: 'Connect approved mobile network',
      description: 'Connect one assigned device to an allowlisted network profile and independently verify the transport, network identity, validation and reachability state.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        deviceId: z.string().regex(SAFE_ID).describe('Assigned emulator or phone identifier'),
        networkId: z.string().regex(SAFE_ID).describe('Opaque allowlisted network profile identifier'),
      },
    },
    async (input) => {
      try {
        const result = await gateway.connectNetwork(input);
        return {
          content: [{ type: 'text', text: result.passed ? 'Observed the approved network successfully.' : `Finding created: ${result.finding.findingId}` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );
  server.registerTool(
    'phone_set_vpn',
    {
      title: 'Set approved VPN exit',
      description: 'Select an allowlisted direct or Android VPN profile and independently verify the resulting Android VPN transport and owning application.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        deviceId: z.string().regex(SAFE_ID).describe('Assigned emulator or phone identifier'),
        exitNodeId: z.string().regex(SAFE_ID).describe('Opaque allowlisted VPN exit identifier'),
      },
    },
    async (input) => {
      try {
        const result = await gateway.setVpn(input);
        return {
          content: [{ type: 'text', text: result.passed ? 'Observed the approved VPN state successfully.' : `Finding created: ${result.finding.findingId}` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );
  server.registerTool(
    'phone_send_sms',
    {
      title: 'Send approved SMS template',
      description: 'Type and submit one allowlisted SMS template to one allowlisted lab contact, then independently verify the outgoing Messages bubble and Android SMS provider record.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        deviceId: z.string().regex(SAFE_ID).describe('Assigned emulator or phone identifier'),
        contactId: z.string().regex(SAFE_ID).describe('Opaque allowlisted lab-contact identifier'),
        templateId: z.string().regex(SAFE_ID).describe('Opaque allowlisted SMS-template identifier'),
      },
    },
    async (input) => {
      try {
        const result = await gateway.sendSms(input);
        return {
          content: [{ type: 'text', text: result.passed ? 'Observed the approved SMS submission successfully.' : `Finding created: ${result.finding.findingId}` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );
  return server;
}

export async function startStdioServer({ gateway }) {
  const server = createMobileMcpServer({ gateway });
  await server.connect(new StdioServerTransport());
  return server;
}
