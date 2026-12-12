#!/usr/bin/env node

import { createHostedRuntimeFromEnvironment } from '../src/runtime-config.js';
import { startStdioServer } from '../src/mcp-server.js';

try {
  const runtime = await createHostedRuntimeFromEnvironment();
  await startStdioServer(runtime);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Could not start mobile MCP server.'}\n`);
  process.exitCode = 1;
}
