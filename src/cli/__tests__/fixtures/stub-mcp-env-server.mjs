/**
 * Test double for `omc mcp` plugin variables: a minimal MCP server whose one `env`
 * tool returns the CLAUDE_* variables and STUB_FROM_CONFIG it was started with, as JSON text.
 *
 * Run directly it serves over stdio.
 */

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export function createEnvStubServer() {
  const server = new Server({ name: 'stub-env', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'env',
        description: 'Returns the CLAUDE_* variables and STUB_FROM_CONFIG it was started with',
        inputSchema: { type: 'object' },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => {
    const seen = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.startsWith('CLAUDE_') || key === 'STUB_FROM_CONFIG'),
    );
    return { content: [{ type: 'text', text: JSON.stringify(seen) }] };
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createEnvStubServer().connect(new StdioServerTransport());
}
