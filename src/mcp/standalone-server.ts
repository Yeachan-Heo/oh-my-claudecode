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
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  McpError,
  RootsListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolRequest, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { registerStandaloneShutdownHandlers } from './standalone-shutdown.js';
import { cleanupOwnedBridgeSessions } from '../tools/python-repl/bridge-manager.js';
import { terminateActiveGhProcesses } from '../lib/gh-process.js';
import { stopAllResearchRunners } from '../lib/research-runner.js';
import { builtinToolNames, getEnabledTools, prepareOnlyToolsProcess, standaloneTools, type ToolDef } from './tool-registry.js';
import { ClientRoots, connectClientRoots } from './client-project.js';
import {
  getMemoryPrompt,
  listMemoryPrompts,
  MemoryPromptError,
  memoryPromptsEnabled,
  type MemoryPromptContext,
} from './memory-prompts.js';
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
import { recordClientCapabilities } from '../secrets/probe.js';
import { killActiveCustomCommands } from '../tools/custom/command-tool.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import {
  listSessionResources,
  readSessionResource,
  registerSessionResources,
  sessionResourcesEnabled,
} from './session-resources.js';
import {
  callStandaloneTool,
  listStandaloneTools,
  pythonTaskContext,
  standaloneCapabilities,
  type StandaloneToolResult,
} from './standalone-handlers.js';
import type { Sdk2Connection } from './sdk2/server.js';

hardenWindowsExeSearch();
// Before the tool list is built. prepareOnlyToolsProcess does not change the directory; the group's calls run in the
// project OMC_MEMORY_PROJECT names, the project the client's roots name, or the start directory (client-project.ts).
prepareOnlyToolsProcess();
installCrashHandlers('mcp');

// The client's roots, read for the calls of the memory group. Connected to the server below, on either SDK path.
const clientRoots = new ClientRoots();
// The built-in tools, and the custom tools once main() has loaded them. Built after the start-up above.
let serverTools: ToolDef[] = standaloneTools(process.env, undefined, clientRoots);

type StandaloneCallToolHandler = (
  request: CallToolRequest,
) => Promise<CallToolResult>;

type StandaloneCallToolRequestRegistrar = (
  schema: typeof CallToolRequestSchema,
  handler: StandaloneCallToolHandler,
) => void;

// Opt-in groups with a registered tool add one index line naming them; with OMC_MEMORY=1 the memory clauses that apply follow.
// The default server sends no instructions.
const instructions = optInInstructions(getEnabledTools(process.env.OMC_DISABLE_TOOLS, serverTools));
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
// The memory prompts exist only with OMC_MEMORY=1; without it the server declares none and answers as before.
const memoryPrompts = memoryPromptsEnabled(process.env);
const memoryPromptContext: MemoryPromptContext = { env: process.env, startDirectory: process.cwd(), roots: clientRoots };
// Resolved on first use, so a server without session resources does not run git at start.
let projectRootCache: string | undefined;
function sessionProjectRoot(): string {
  if (projectRootCache === undefined) projectRootCache = resolveToWorktreeRoot(process.env.CLAUDE_PROJECT_DIR);
  return projectRootCache;
}

// Create the MCP server
const server = new Server(
  {
    name: 't',
    version: '1.0.0',
  },
  {
    capabilities: {
      ...standaloneCapabilities({ toolListChanged: sshGroupEnabled || announcesListChanges, resources: sessionResources }),
      ...(memoryPrompts ? { prompts: {} } : {}),
    },
    ...(instructions ? { instructions } : {}),
  }
);
// SDK 1.x speaks only the 2025 revisions, whose clients list their roots when they declare the capability.
connectClientRoots(clientRoots, server, () => true);
server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
  clientRoots.changed();
});

// Session transcripts of the current project as resources (OMC_SESSION_RESOURCES=1).
if (sessionResources) {
  registerSessionResources(server, sessionProjectRoot(), process.env.CLAUDE_PROJECT_DIR);
}

// The memory prompts, with the capability declared above. The same definitions serve the SDK 2.x path (sdk2/server.ts).
if (memoryPrompts) {
  server.setRequestHandler(ListPromptsRequestSchema, async () => listMemoryPrompts());
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    try {
      return await getMemoryPrompt(request.params.name, request.params.arguments, memoryPromptContext);
    } catch (error) {
      if (error instanceof MemoryPromptError) throw new McpError(ErrorCode.InvalidParams, error.message);
      throw error;
    }
  });
}

// The start-up load of the custom tools, started once the host has initialized the session.
let customToolsStartup: Promise<void> | undefined;

// The SDK 2.x connection, when OMC_MCP_SDK=2 selected it in main().
let sdk2: Sdk2Connection | undefined;

// List available tools — delegates to tool-registry so tests exercise the same path.
server.setRequestHandler(ListToolsRequestSchema, async () => listStandaloneTools(serverTools));

// Sends the host the new tool list after a change to the custom tools or to the enabled extension servers.
const notifyToolListChanged = (): void => {
  // The list keeps the OMC_ONLY_TOOLS group and its project, as the server started with them.
  serverTools = standaloneTools(process.env, undefined, clientRoots);
  if (sdk2) {
    sdk2.notifyToolListChanged();
    return;
  }
  server.sendToolListChanged().catch((error: unknown) => {
    console.error(`OMC tool list change not sent: ${error instanceof Error ? error.message : String(error)}`);
  });
};

// Built-in tools answer at once. A name that is not loaded yet may be a custom tool still in the start-up load, so only then
// wait for that load before the call.
async function callServerTool(name: string, args: unknown, signal?: AbortSignal): Promise<StandaloneToolResult> {
  if (customToolsStartup && !getEnabledTools(undefined, serverTools).some((tool) => tool.name === name)) {
    await customToolsStartup;
  }
  return callStandaloneTool(serverTools, name, args, { signal });
}

// Handle tool calls
const setStandaloneCallToolRequestHandler =
  (server.setRequestHandler as unknown as StandaloneCallToolRequestRegistrar).bind(server);

setStandaloneCallToolRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  return callServerTool(name, args);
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
    await (sdk2 ? sdk2.close() : server.close());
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
  if (process.env.OMC_MCP_SDK === '2') {
    // Loaded only on this path, so the default server does not load the SDK 2.x.
    const { serveSdk2 } = await import('./sdk2/server.js');
    sdk2 = serveSdk2({
      name: 't',
      version: '1.0.0',
      ...(instructions ? { instructions } : {}),
      toolListChanged: sshGroupEnabled || announcesListChanges,
      clientRoots,
      listTools: () => listStandaloneTools(serverTools),
      callTool: callServerTool,
      ...(memoryPrompts ? { memoryPrompts: memoryPromptContext } : {}),
      ...(sessionResources
        ? {
            sessionResources: {
              list: () => listSessionResources(sessionProjectRoot(), process.env.CLAUDE_PROJECT_DIR),
              read: (uri: string) => readSessionResource(sessionProjectRoot(), uri, process.env.CLAUDE_PROJECT_DIR),
            },
          }
        : {}),
      tasks: {
        stateDir: getGlobalOmcStatePath('mcp-tasks'),
        taskContext: pythonTaskContext,
      },
      ...(secretsProbe ? { onInitialized: recordClientCapabilities } : {}),
    }, {
      onerror: (error: Error) => console.error(`OMC MCP transport error: ${error.message}`),
    });
    if (sshGroupEnabled) {
      onSshHostsChanged(() => sdk2?.notifyToolListChanged());
      watchSshHostFiles();
    }
    // The SDK 1.x server object is never connected on this path, so its oninitialized hook never fires: load here.
    // The load starts on the next turn of the event loop, after the requests this turn has read. A custom module still
    // blocks the loop while it is evaluated, so a host that sends initialize after that point waits for it.
    if (customToolsEnabled) {
      customToolsStartup = new Promise<void>((resolve) => setImmediate(resolve)).then(loadCustomToolsAtStart);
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
