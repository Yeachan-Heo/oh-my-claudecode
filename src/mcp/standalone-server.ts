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
import { terminateActiveGhProcesses } from '../lib/gh-process.js';
import { stopAllResearchRunners } from '../lib/research-runner.js';
import { allTools, buildAllTools, buildListToolsResponse, builtinToolNames, getEnabledTools, type ToolDef } from './tool-registry.js';
import { closeLspOnShutdown } from '../tools/lsp/shutdown.js';
import { shutdownDebugSessions } from '../tools/debug/session.js';
import { optInInstructions } from '../tools/opt-in-tools.js';
import { killActiveCodegraphChildren } from '../tools/codegraph-tools.js';
import { configureCustomTools, notifyCustomToolsChanged, reloadCustomTools } from '../tools/custom/state.js';
import { closeAllExtServers, configureExtManager, isExtManagerEnabled } from './ext-manager.js';
import { closeAllSkillMcp } from './skill-mcp.js';
import { isToolGroupEnabled, parseEnabledGroups } from '../../scripts/lib/tool-groups.mjs';
import { installCrashHandlers } from '../../scripts/lib/crash-log.cjs';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { onSshHostsChanged, watchSshHostFiles } from '../lib/ssh-hosts.js';
import { killActiveCodegraphChildren } from '../tools/codegraph-tools.js';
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
import { terminateActiveSshProcesses } from '../tools/ssh-tools.js';
import { resolveToWorktreeRoot } from '../lib/worktree-paths.js';
import { registerSessionResources, serverCapabilities, sessionResourcesEnabled } from './session-resources.js';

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
const sessionResources = sessionResourcesEnabled();
// Resolved on first use, so a server without session resources does not run git at start.
let projectRootCache: string | undefined;
function sessionProjectRoot(): string {
  if (projectRootCache === undefined) projectRootCache = resolveToWorktreeRoot(process.env.CLAUDE_PROJECT_DIR);
  return projectRootCache;
}

// Create the MCP server
const sessionResources = sessionResourcesEnabled();
const server = new Server(
  {
    name: 't',
    version: '1.0.0',
  },
  {
    capabilities: standaloneCapabilities({ toolListChanged: sshGroupEnabled || announcesListChanges, resources: sessionResources }),
    ...(instructions ? { instructions } : {}),
  }
);

// Session transcripts of the current project as resources (OMC_SESSION_RESOURCES=1).
if (sessionResources) {
  registerSessionResources(server, sessionProjectRoot());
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
// and become orphaned, consuming memory indefinitely. A running CodeGraph query
// is killed here too: its deadline dies with this process, so it would be orphaned.
async function gracefulShutdown(signal: string): Promise<void> {
  terminateActiveGhProcesses();
  // Hard deadline: exit even if cleanup hangs (e.g. unresponsive LSP server)
  const forceExitTimer = setTimeout(() => {
    killActiveCodegraphChildren();
    terminateActiveGhProcesses();
    process.exit(1);
  }, 5_000);
  forceExitTimer.unref();

  console.error(`OMC MCP Server: received ${signal}, disconnecting LSP servers...`);

  // Before the first await: the Python bridge cleanup can use the whole force-exit budget, and a CodeGraph query
  // left behind then has lost its deadline with this process.
  try {
    killActiveCodegraphChildren();
  } catch {
    // Best-effort — do not block exit
  }
  // A debug adapter started by the debug tool is a child process too; close it with the server.
  await shutdownDebugSessions();
  try {
    terminateActiveSshProcesses();
  } catch {
    // Best-effort — do not block exit
  }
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
    await closeAllSkillMcp();
  } catch {
    // Best-effort — do not block exit
  }
  try {
    await (sdk2 ? sdk2.close() : server.close());
  } catch {
    // Best-effort — MCP transport cleanup
  }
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
  try {
    notifyCustomToolsChanged();
  } catch (error) {
    console.error(`OMC custom tools: tool list change not sent: ${error instanceof Error ? error.message : String(error)}`);
  }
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
    // The custom tools load once the host has initialized the session, so a slow or broken custom file cannot hold up the
    // handshake or the built-in tools. The load ends with the same notification as a reload.
    server.oninitialized = () => {
      void loadCustomToolsAtStart();
    };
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
      toolListChanged: sshGroupEnabled || announcesListChanges,
      listTools: () => listStandaloneTools(serverTools),
      callTool: (name, args) => callStandaloneTool(serverTools, name, args),
      ...(sessionResources
        ? {
            sessionResources: {
              list: () => listSessionResources(sessionProjectRoot()),
              read: (uri: string) => readSessionResource(sessionProjectRoot(), uri),
            },
          }
        : {}),
      tasks: {
        stateDir: getGlobalOmcStatePath('mcp-tasks'),
        taskContext: pythonTaskContext,
        interrupt: (context) => interruptPythonTask(serverTools, context),
      },
    });
    if (sshGroupEnabled) {
      onSshHostsChanged(() => sdk2?.notifyToolListChanged());
      watchSshHostFiles();
    }
    // The SDK 1.x server object is never connected on this path, so its oninitialized hook never fires: load here.
    // The load starts on the next turn of the event loop, after the requests this turn has read. A custom module still
    // blocks the loop while it is evaluated, so a host that sends initialize after that point waits for it.
    if (customToolsEnabled) {
      setImmediate(() => {
        void loadCustomToolsAtStart();
      });
    }
    console.error('OMC Tools MCP Server (SDK 2.x) running on stdio');
    return;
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
