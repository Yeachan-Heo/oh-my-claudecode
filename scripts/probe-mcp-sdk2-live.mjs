/* global process, console, URL */
/**
 * Owner probe for the SDK 2.x standalone server (OMC_MCP_SDK=2). Not run by CI.
 *
 * Part 1 (runs anywhere after a build): starts dist/mcp/standalone-server.js with OMC_MCP_SDK=2 and a temporary HOME,
 * lists the tools and runs a python execute of five seconds over stdio. A 2025-era client gets a plain result.
 *
 * Part 2 (manual, needs a logged-in Claude Code 2.1.304 or later in an interactive session): with OMC_MCP_SDK=2 set in
 * the session, ask it to run python_repl with `import time; time.sleep(5); print(7)` and check that the footer shows
 * "1 MCP task" and the line "MCP task ... completed" appears. Record the Claude Code version in docs/MCP-SDK2.md.
 *
 * Usage: node scripts/probe-mcp-sdk2-live.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'omc-sdk2-probe-'));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(root, 'dist', 'mcp', 'standalone-server.js')],
  env: { ...process.env, HOME: home, OMC_MCP_SDK: '2' },
  stderr: 'inherit',
});
const client = new Client({ name: 'omc-sdk2-probe', version: '1.0.0' });

try {
  await client.connect(transport);
  const listed = await client.listTools();
  console.log(`tools listed: ${listed.tools.length}`);

  const started = Date.now();
  const result = await client.callTool({
    name: 'python_repl',
    arguments: {
      action: 'execute',
      researchSessionID: 'omc-sdk2-probe',
      code: 'import time; time.sleep(5); print(7)',
    },
  });
  console.log(`python_repl after ${Date.now() - started} ms: ${JSON.stringify(result.content)}`);
} finally {
  await client.close();
  rmSync(home, { recursive: true, force: true });
}
