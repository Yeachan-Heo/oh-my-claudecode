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
import { terminateActiveGhProcesses } from '../lib/gh-process.js';
import { stopAllResearchRunners } from '../lib/research-runner.js';
import { allTools, buildAllTools, buildListToolsResponse, builtinToolNames, getEnabledTools, type ToolDef } from './tool-registry.js';
import { closeLspOnShutdown } from '../tools/lsp/shutdown.js';
import { shutdownDebugSessions } from '../tools/debug/session.js';
import { optInInstructions } from '../tools/opt-in-tools.js';
import { configureCustomTools, notifyCustomToolsChanged, reloadCustomTools } from '../tools/custom/state.js';
import { killActiveCodegraphChildren } from '../tools/codegraph-tools.js';
import { closeAllExtServers, configureExtManager } from './ext-manager.js';
import { isExtManagerEnabled } from '../installer/mcp-registry.js';
import { closeAllSkillMcp } from './skill-mcp.js';
import { isToolGroupEnabled, parseEnabledGroups } from '../../scripts/lib/tool-groups.mjs';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { onSshHostsChanged, watchSshHostFiles } from '../lib/ssh-hosts.js';
import { installCrashHandlers } from '../../scripts/lib/crash-log.cjs';
import { terminateActiveSshProcesses } from '../tools/ssh-tools.js';
import { resolveToWorktreeRoot } from '../lib/worktree-paths.js';
import { registerSessionResources, serverCapabilities, sessionResourcesEnabled } from './session-resources.js';
import { recordClientCapabilities } from '../secrets/probe.js';
import { killActiveCustomCommands } from '../tools/custom/command-tool.js';

hardenWindowsExeSearch();
installCrashHandlers('mcp');

type StandaloneCallToolHandler = (
  request: CallToolRequest,
) => Promise<CallToolResult>;

type StandaloneCallToolRequestRegistrar = (
  schema: typeof CallToolRequestSchema,
  handler: StandaloneCallToolHandler,
) => void;

// Opt-in groups with a registered tool add one index line naming them; the default server sends no instructions.
const instructions = optInInstructions(getEnabledTools(process.env.OMC_DISABLE_TOOLS));
// The ssh group changes its tool description while the server runs (the host list), so it declares listChanged.
const sshGroupEnabled = isToolGroupEnabled(
  TOOL_CATEGORIES.SSH,
  process.env.OMC_ENABLE_TOOLS,
  process.env.OMC_DISABLE_TOOLS,
);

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
    capabilities: {
      ...serverCapabilities(sessionResources),
      tools: sshGroupEnabled || announcesListChanges ? { listChanged: true } : {},
    },
    ...(instructions ? { instructions } : {}),
  }
);

// Session transcripts of the current project as resources (OMC_SESSION_RESOURCES=1).
if (sessionResources) {
  registerSessionResources(server, resolveToWorktreeRoot(process.env.CLAUDE_PROJECT_DIR), process.env.CLAUDE_PROJECT_DIR);
}

// The built-in tools, and the custom tools once main() has loaded them.
let serverTools: ToolDef[] = allTools;
// The start-up load of the custom tools, started once the host has initialized the session.
let customToolsStartup: Promise<void> | undefined;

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
  // Built-in tools answer at once. A name that is not loaded yet may be a custom tool still in the start-up load, so only then
  // wait for that load and look again.
  let tool = getStandaloneTools().find(t => t.name === name);
  if (!tool && customToolsStartup) {
    await customToolsStartup;
    tool = getStandaloneTools().find(t => t.name === name);
  }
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
// and become orphaned, consuming memory indefinitely. A running CodeGraph query
// is killed here too: its deadline dies with this process, so it would be orphaned.
async function gracefulShutdown(signal: string): Promise<void> {
  terminateActiveGhProcesses();
  // Hard deadline: exit even if cleanup hangs (e.g. unresponsive LSP server)
  const forceExitTimer = setTimeout(() => {
    killActiveCustomCommands();
    killActiveCodegraphChildren();
    terminateActiveSshProcesses();
    terminateActiveGhProcesses();
    process.exit(1);
  }, 5_000);
  forceExitTimer.unref();

  console.error(`OMC MCP Server: received ${signal}, disconnecting LSP servers...`);

  // Before the first await: the Python bridge cleanup can use the whole force-exit budget, and a CodeGraph query
  // left behind then has lost its deadline with this process. The ssh children are stopped here for the same reason.
  try {
    killActiveCustomCommands();
    killActiveCodegraphChildren();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    terminateActiveSshProcesses();
  } catch {
    // Best-effort — do not block exit
  }
  // A debug adapter started by the debug tool is a child process too; close it with the server. The close runs
  // alongside the cleanup below, so its disconnect (up to 2 s) does not take the budget of that cleanup.
  const debugClosed = shutdownDebugSessions().catch(() => {
    // Best-effort — do not block exit
  });
  try {
    await cleanupOwnedBridgeSessions();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await stopAllResearchRunners();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await closeAllExtServers();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await closeLspOnShutdown();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await closeAllSkillMcp({ final: true });
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await server.close();
  } catch {
    // Best-effort — MCP transport cleanup
  }
  await debugClosed;
  terminateActiveGhProcesses();
  process.exit(0);
}

registerStandaloneShutdownHandlers({
  onShutdown: gracefulShutdown,
});

async function loadCustomToolsAtStart(): Promise<void> {
  try {
    await reloadCustomTools();
  } catch (error) {
    console.error(
      `OMC custom tools: start-up load failed, the built-in tools stay available: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  notifyCustomToolsChanged();
}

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
  }
  // Owner probe (OMC_SECRETS_PROBE=1): the capabilities that the client declares are recorded (scripts/secret-probe.mjs).
  const secretsProbe = process.env.OMC_SECRETS_PROBE === '1';
  // The custom tools load once the host has initialized the session, so a slow or broken custom file cannot hold up the
  // handshake or the built-in tools. The load ends with the same notification as a reload.
  if (customToolsEnabled || secretsProbe) {
    server.oninitialized = () => {
      if (customToolsEnabled) customToolsStartup = loadCustomToolsAtStart();
      if (secretsProbe) recordClientCapabilities(server.getClientCapabilities());
    };
  }
  if (extManagerEnabled) {
    configureExtManager({
      onChange: notifyToolListChanged,
      log: (line) => console.error(`OMC extension manager: ${line}`),
    });
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (sshGroupEnabled) {
    onSshHostsChanged(() => {
      server.sendToolListChanged().catch((error: unknown) => {
        console.error('OMC MCP Server: could not send tools/list_changed:', error);
      });
    });
    watchSshHostFiles();
  }
  console.error('OMC Tools MCP Server running on stdio');
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
