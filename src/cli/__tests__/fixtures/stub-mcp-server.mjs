/**
 * Test double for `omc mcp`: a minimal MCP server with one `echo` tool.
 *
 * Run directly it serves over stdio; tests import createStubServer to serve
 * the same tool over HTTP.
 */

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

export function createStubServer() {
  const server = new Server({ name: 'stub', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'echo',
        description: 'Returns the text argument',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
      {
        name: 'shape',
        description: 'Returns the arguments it received as JSON text',
        inputSchema: { type: 'object' },
      },
      {
        name: 'fail',
        description: 'Returns a tool error (isError: true)',
        inputSchema: { type: 'object' },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (name === 'shape') {
      return { content: [{ type: 'text', text: JSON.stringify(args ?? {}) }] };
    }
    if (name === 'fail') {
      return { isError: true, content: [{ type: 'text', text: 'tool failed' }] };
    }
    if (name !== 'echo') {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }
    return { content: [{ type: 'text', text: String(args?.text ?? '') }] };
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createStubServer().connect(new StdioServerTransport());
}
