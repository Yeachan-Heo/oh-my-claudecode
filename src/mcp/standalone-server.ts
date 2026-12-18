#!/usr/bin/env node
/**
 * Standalone MCP Server for OMC Tools
 *
 * This server exposes LSP, AST, and Python REPL tools via stdio transport
 * for discovery by Claude Code's MCP management system.
 *
 * Usage: node dist/mcp/standalone-server.js
 *
 * The SDK 1.x path is the default. OMC_MCP_SDK=2 serves the same tools on the SDK 2.x (src/mcp/sdk2/server.ts).
 */

import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolRequest, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { registerStandaloneShutdownHandlers } from './standalone-shutdown.js';
import { cleanupOwnedBridgeSessions } from '../tools/python-repl/bridge-manager.js';
import { allTools, buildAllTools, builtinToolNames, type ToolDef } from './tool-registry.js';
import { disconnectAll as disconnectAllLsp } from '../tools/lsp/index.js';
import { optInInstructions } from '../tools/opt-in-tools.js';
import { configureCustomTools, reloadCustomTools } from '../tools/custom/state.js';
import { configureExtManager, isExtManagerEnabled } from './ext-manager.js';
import { closeAllSkillMcp } from './skill-mcp.js';
import { isToolGroupEnabled, parseEnabledGroups } from '../../scripts/lib/tool-groups.mjs';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { resolveToWorktreeRoot } from '../lib/worktree-paths.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import {
  listSessionResources,
  readSessionResource,
  registerSessionResources,
  sessionResourcesEnabled,
} from './session-resources.js';
import {
  callStandaloneTool,
  interruptPythonTask,
  listStandaloneTools,
  pythonTaskContext,
  standaloneCapabilities,
} from './standalone-handlers.js';
import type { Sdk2Connection } from './sdk2/server.js';

hardenWindowsExeSearch();

type StandaloneCallToolHandler = (
  request: CallToolRequest,
) => Promise<CallToolResult>;

type StandaloneCallToolRequestRegistrar = (
  schema: typeof CallToolRequestSchema,
  handler: StandaloneCallToolHandler,
) => void;

// Opt-in groups add one instructions line each; the default server sends no instructions.
const instructions = optInInstructions(process.env);
// The custom group and the extension manager change the tool list while the server runs, so they announce list changes.
const customToolsEnabled = isToolGroupEnabled(
  TOOL_CATEGORIES.CUSTOM,
  process.env.OMC_ENABLE_TOOLS,
  process.env.OMC_DISABLE_TOOLS,
);
const extManagerEnabled = isExtManagerEnabled(process.env);
const announcesListChanges = customToolsEnabled || extManagerEnabled;
const sessionResources = sessionResourcesEnabled();
const projectRoot = resolveToWorktreeRoot(process.env.CLAUDE_PROJECT_DIR);

// Create the MCP server
const server = new Server(
  {
    name: 't',
    version: '1.0.0',
  },
  {
    capabilities: standaloneCapabilities({ toolListChanged: announcesListChanges, resources: sessionResources }),
    ...(instructions ? { instructions } : {}),
  }
);

// Session transcripts of the current project as resources (OMC_SESSION_RESOURCES=1).
if (sessionResources) {
  registerSessionResources(server, projectRoot);
}

// The built-in tools, and the custom tools once main() has loaded them.
let serverTools: ToolDef[] = allTools;

// The SDK 2.x connection, when OMC_MCP_SDK=2 selected it in main().
let sdk2: Sdk2Connection | undefined;

// List available tools — delegates to tool-registry so tests exercise the same path.
server.setRequestHandler(ListToolsRequestSchema, async () => listStandaloneTools(serverTools));

// Sends the host the new tool list after a change to the custom tools or to the enabled extension servers.
const notifyToolListChanged = (): void => {
  serverTools = buildAllTools();
  if (sdk2) {
    sdk2.notifyToolListChanged();
    return;
  }
  server.sendToolListChanged().catch((error: unknown) => {
    console.error(`OMC tool list change not sent: ${error instanceof Error ? error.message : String(error)}`);
  });
};

// Handle tool calls
const setStandaloneCallToolRequestHandler =
  (server.setRequestHandler as unknown as StandaloneCallToolRequestRegistrar).bind(server);

setStandaloneCallToolRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  return callStandaloneTool(serverTools, name, args);
});

// Graceful shutdown: disconnect LSP servers on process termination (#768).
// Without this, LSP child processes (e.g. jdtls) survive the MCP server exit
// and become orphaned, consuming memory indefinitely.
async function gracefulShutdown(signal: string): Promise<void> {
  // Hard deadline: exit even if cleanup hangs (e.g. unresponsive LSP server)
  const forceExitTimer = setTimeout(() => process.exit(1), 5_000);
  forceExitTimer.unref();

  console.error(`OMC MCP Server: received ${signal}, disconnecting LSP servers...`);

  try {
    await cleanupOwnedBridgeSessions();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await disconnectAllLsp();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await closeAllSkillMcp();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await (sdk2 ? sdk2.close() : server.close());
  } catch {
    // Best-effort — MCP transport cleanup
  }
  process.exit(0);
}

registerStandaloneShutdownHandlers({
  onShutdown: gracefulShutdown,
});

// Start the server
async function main() {
  const unknownGroups = parseEnabledGroups(process.env.OMC_ENABLE_TOOLS).unknown;
  if (unknownGroups.length > 0) {
    console.error(`OMC_ENABLE_TOOLS: unknown tool group(s) ignored: ${unknownGroups.join(', ')}`);
  }
  if (customToolsEnabled) {
    configureCustomTools({
      env: process.env,
      cwd: process.cwd(),
      reserved: builtinToolNames(),
      log: (line) => console.error(`OMC custom tools: ${line}`),
      onChange: notifyToolListChanged,
    });
    await reloadCustomTools();
    serverTools = buildAllTools();
  }
  if (extManagerEnabled) {
    configureExtManager({
      onChange: notifyToolListChanged,
      log: (line) => console.error(`OMC extension manager: ${line}`),
    });
  }
  if (process.env.OMC_MCP_SDK === '2') {
    // Loaded only on this path, so the default server does not load the SDK 2.x.
    const { serveSdk2 } = await import('./sdk2/server.js');
    sdk2 = serveSdk2({
      name: 't',
      version: '1.0.0',
      ...(instructions ? { instructions } : {}),
      toolListChanged: announcesListChanges,
      listTools: () => listStandaloneTools(serverTools),
      callTool: (name, args) => callStandaloneTool(serverTools, name, args),
      ...(sessionResources
        ? {
            sessionResources: {
              list: () => listSessionResources(projectRoot),
              read: (uri: string) => readSessionResource(projectRoot, uri),
            },
          }
        : {}),
      tasks: {
        stateDir: getGlobalOmcStatePath('mcp-tasks'),
        taskContext: pythonTaskContext,
        interrupt: (context) => interruptPythonTask(serverTools, context),
      },
    });
    console.error('OMC Tools MCP Server (SDK 2.x) running on stdio');
    return;
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('OMC Tools MCP Server running on stdio');
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
