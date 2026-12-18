#!/usr/bin/env node
/**
 * Standalone MCP Server for OMC Tools
 *
 * This server exposes LSP, AST, and Python REPL tools via stdio transport
 * for discovery by Claude Code's MCP management system.
 *
 * Usage: node dist/mcp/standalone-server.js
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
import { allTools, buildAllTools, buildListToolsResponse, builtinToolNames, getEnabledTools, type ToolDef } from './tool-registry.js';
import { disconnectAll as disconnectAllLsp } from '../tools/lsp/index.js';
import { optInInstructions } from '../tools/opt-in-tools.js';
import { configureCustomTools, reloadCustomTools } from '../tools/custom/state.js';
import { configureExtManager, isExtManagerEnabled } from './ext-manager.js';
import { closeAllSkillMcp } from './skill-mcp.js';
import { isToolGroupEnabled, parseEnabledGroups } from '../../scripts/lib/tool-groups.mjs';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { resolveToWorktreeRoot } from '../lib/worktree-paths.js';
import { registerSessionResources, serverCapabilities, sessionResourcesEnabled } from './session-resources.js';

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

// Create the MCP server
const sessionResources = sessionResourcesEnabled();
const server = new Server(
  {
    name: 't',
    version: '1.0.0',
  },
  {
    capabilities: serverCapabilities(sessionResources, announcesListChanges),
    ...(instructions ? { instructions } : {}),
  }
);

// Session transcripts of the current project as resources (OMC_SESSION_RESOURCES=1).
if (sessionResources) {
  registerSessionResources(server, resolveToWorktreeRoot(process.env.CLAUDE_PROJECT_DIR));
}

// The built-in tools, and the custom tools once main() has loaded them.
let serverTools: ToolDef[] = allTools;

// List available tools — delegates to tool-registry so tests exercise the same path.
server.setRequestHandler(ListToolsRequestSchema, async () => buildListToolsResponse(undefined, serverTools));
const getStandaloneTools = () => getEnabledTools(undefined, serverTools);

// Sends the host the new tool list after a change to the custom tools or to the enabled extension servers.
const notifyToolListChanged = (): void => {
  serverTools = buildAllTools();
  server.sendToolListChanged().catch((error: unknown) => {
    console.error(`OMC tool list change not sent: ${error instanceof Error ? error.message : String(error)}`);
  });
};

// Handle tool calls
const setStandaloneCallToolRequestHandler =
  (server.setRequestHandler as unknown as StandaloneCallToolRequestRegistrar).bind(server);

setStandaloneCallToolRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  const tool = getStandaloneTools().find(t => t.name === name);
  if (!tool) {
    return {
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }

  try {
    const result = await tool.handler((args ?? {}) as unknown);
    return {
      content: result.content,
      isError: result.isError ?? false,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: 'text', text: `Error: ${errorMessage}` }],
      isError: true,
    };
  }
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
    await server.close();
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
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('OMC Tools MCP Server running on stdio');
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
