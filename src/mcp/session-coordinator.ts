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
import { isSameEntryRealpath } from '../utils/entry-realpath.js';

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
    // The poll starts only once the cursors are set: a start that cannot set them stays off rather than posting the whole
    // history. The rows already in the logs at first start are not posted; every row after that is posted once. A failed
    // poll is logged, never thrown into the timer.
    try {
      await seedWebhookCursors(webhook, registryKeys());
      setInterval(() => {
        try {
          deliverWebhookEvents(webhook, registryKeys()).catch((error: unknown) => console.error('session coordinator webhook:', error));
        } catch (error) {
          console.error('session coordinator webhook:', error);
        }
      }, WEBHOOK_INTERVAL_MS).unref();
    } catch (error) {
      console.error('session coordinator webhook: not started:', error);
    }
  }
  console.error('OMC session coordinator running on stdio');
}

/**
 * True when argv[1] names this module's file, also through a symlink: a stale plugin version directory is relinked to the
 * current one, so the path the client starts is not the path the module is loaded from.
 */
export function isEntryPoint(entryPath: string | undefined, moduleUrl: string): boolean {
  return !!entryPath && isSameEntryRealpath(pathToFileURL(entryPath).href, moduleUrl);
}

// The bundle runs the server when it is the entry point (argv[1]); importing the module (the CLI, the tests) does not.
const entryPoint = process.argv[1];
if (isEntryPoint(entryPoint, import.meta.url) && process.env.NODE_ENV !== 'test') {
  runSessionCoordinatorServer().catch((error) => {
    console.error('Failed to start session coordinator:', error);
    process.exit(1);
  });
}
