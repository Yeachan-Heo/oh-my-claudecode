/**
 * Stdio adapter of the session coordinator. The tools live in src/coordinator/ (no MCP there); this file only maps
 * the MCP requests to them. It is a separate server: it is not in the plugin's .mcp.json and not in the MCP registry,
 * so an ordinary session does not pay for its tools.
 *
 * Run it as `omc session-coordinator serve` or as the bundle bridge/session-coordinator-mcp.cjs.
 */
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { pathToFileURL } from 'node:url';
import { callCoordinatorTool, coordinatorToolDefinitions } from '../coordinator/tools.js';
import { deliverWebhookEvents, seedWebhookCursors, webhookTargetOf } from '../coordinator/webhook.js';
import { readRegistry } from '../coordinator/registry.js';

// The coordinator starts the `claude` starter: no executable in the working directory may stand in for it on Windows.
hardenWindowsExeSearch();

const WEBHOOK_INTERVAL_MS = 2_000;

const registryKeys = (): string[] => readRegistry().map((entry) => entry.key);

export function listToolsResponse(env: NodeJS.ProcessEnv = process.env) {
  return { tools: coordinatorToolDefinitions({ mutations: env.OMC_COORDINATOR_MCP_MUTATIONS === '1' }) };
}

export async function callToolResponse(name: string, args: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv = process.env) {
  const result = await callCoordinatorTool(name, args ?? {}, { env });
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    isError: !result.ok,
  };
}

export function createSessionCoordinatorServer(): Server {
  const server = new Server({ name: 'session-coordinator', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => listToolsResponse());
  server.setRequestHandler(CallToolRequestSchema, async (request) => callToolResponse(request.params.name, request.params.arguments));
  return server;
}

export async function runSessionCoordinatorServer(): Promise<void> {
  const server = createSessionCoordinatorServer();
  await server.connect(new StdioServerTransport());
  const webhook = webhookTargetOf(process.env);
  if (webhook) {
    // The rows already in the logs at start are not posted again; every row after that is posted once. The poll runs while
    // the server runs, and a failed poll is logged, never thrown into the timer.
    try {
      seedWebhookCursors(webhook, registryKeys());
    } catch (error) {
      console.error('session coordinator webhook: the registry could not be read at start:', error);
    }
    setInterval(() => {
      try {
        deliverWebhookEvents(webhook, registryKeys()).catch((error: unknown) => console.error('session coordinator webhook:', error));
      } catch (error) {
        console.error('session coordinator webhook:', error);
      }
    }, WEBHOOK_INTERVAL_MS).unref();
  }
  console.error('OMC session coordinator running on stdio');
}

// The bundle runs the server when it is the entry point (argv[1]); importing the module (the CLI, the tests) does not.
const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href && process.env.NODE_ENV !== 'test') {
  runSessionCoordinatorServer().catch((error) => {
    console.error('Failed to start session coordinator:', error);
    process.exit(1);
  });
}
