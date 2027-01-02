/**
 * OMC Tools Server - In-process MCP server for custom tools
 *
 * Exposes the tools of the standalone registry (tool-registry.ts), plus the interop tools when
 * OMC_INTEROP_TOOLS_ENABLED=1, via the Claude Agent SDK's createSdkMcpServer helper for local
 * Node.js Agent SDK integrations. This is not a VS Code extension host or CI runner by itself.
 */

import { resolve } from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { getInteropTools } from "../interop/mcp-bridge.js";
import { TOOL_CATEGORIES, type ToolCategory } from "../constants/index.js";
import { bindCodegraphTool, codegraphTool } from "../tools/codegraph-tools.js";
import { createMemTools } from "../tools/mem-tools.js";
import { createSshTools } from "../tools/ssh-tools.js";
import { createSshFileTools } from "../tools/ssh-file-tools.js";
import { createOutputTools } from "../tools/output-tools.js";
import { createCompressTools } from "../tools/compress-tools.js";
import { createSandboxTools } from "../tools/sandbox/sandbox-tools.js";
import { allTools as registryTools, prepareOnlyToolsProcess, standaloneTools } from "./tool-registry.js";
import { filterDisabledTools, parseOnlyTools, tagCategory } from "./disable-tools.js";
import { withWriteOrigin } from "../lib/write-origin.js";
export { DISABLE_TOOLS_GROUP_MAP, parseDisabledGroups } from "./disable-tools.js";

export interface OmcToolContext {
  workingDirectory?: string;
}

// Type for our tool definitions
interface ToolDef {
  name: string;
  description: string;
  describe?: () => string;
  category?: ToolCategory;
  schema: Record<string, unknown>;
  _meta?: { 'anthropic/requiresUserInteraction'?: boolean };
  handler: (args: unknown, context?: OmcToolContext) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
}


/** The `workingDirectory` argument of a call when it is a non-empty string; the directory the call writes from. */
function workingDirectoryOf(args: unknown): string | undefined {
  const workingDirectory = typeof args === "object" && args !== null ? (args as { workingDirectory?: unknown }).workingDirectory : undefined;
  return typeof workingDirectory === "string" && workingDirectory.length > 0 ? workingDirectory : undefined;
}

// OMC_ONLY_TOOLS names the same group as in the standalone server, which lists only that group. The process is prepared the way the
// standalone server prepares it (the memory switch, the Windows executable search). With a group, interop tools are not listed.
const onlyToolsGroup = parseOnlyTools(process.env.OMC_ONLY_TOOLS);
prepareOnlyToolsProcess();

// Aggregate all custom tools with category metadata (full list, unfiltered)
const interopToolsEnabled = process.env.OMC_INTEROP_TOOLS_ENABLED === '1' && onlyToolsGroup === undefined;
const interopTools: ToolDef[] = interopToolsEnabled
  ? tagCategory(getInteropTools() as unknown as ToolDef[], TOOL_CATEGORIES.INTEROP)
  : [];

// The standalone registry's tools, with their categories and the OMC_TASK_LIST, OMC_OUTPUT_INDEX and OMC_RECALL_SEARCH opt-ins,
// come first. The skill MCP tools are left out: only the standalone server closes the skill MCP servers on shutdown.
// Custom tools are loaded by the standalone server only, so custom_tools_reload would answer with an error here.
export const allTools: ToolDef[] = [
  // The extension manager runs in the standalone server only, which announces the list changes it makes.
  ...(registryTools as unknown as ToolDef[]).filter(
    (tool) =>
      tool.category !== TOOL_CATEGORIES.CUSTOM &&
      tool.category !== TOOL_CATEGORIES.EXT &&
      tool.category !== TOOL_CATEGORIES.SKILL_MCP,
  ),
  ...interopTools,
];

// Read OMC_DISABLE_TOOLS once at startup and filter tools accordingly
const enabledTools: ToolDef[] = filterDisabledTools(allTools);

// The tools one server lists. Without a group these are the module's tools. With a group they are the group's tools of the standalone
// registry built for the server's directory, so each call of them runs in that directory (client-project.ts), not in the host's.
function toolsForDirectory(workingDirectory: string | undefined): ToolDef[] {
  if (onlyToolsGroup === undefined || workingDirectory === undefined) return enabledTools;
  return filterDisabledTools(standaloneTools(process.env, workingDirectory) as unknown as ToolDef[]);
}

// A session-scoped tool reads its project from the session directory, so bind that directory into the tool itself:
// CodeGraph, the mem, output, compress and sandbox tools resolve their project from it, and the ssh tools read that project's ssh host registry.
function bindToSession(t: ToolDef, context?: OmcToolContext): ToolDef {
  const workingDirectory = context?.workingDirectory;
  if (workingDirectory === undefined) return t;
  if (t.name === codegraphTool.name) return bindCodegraphTool(workingDirectory) as ToolDef;
  const sshTool = [...createSshTools(workingDirectory), ...createSshFileTools(workingDirectory)].find(
    (tool) => tool.name === t.name,
  );
  if (sshTool) return { ...t, ...(sshTool as unknown as ToolDef) };
  const projectTool = [
    ...createOutputTools(workingDirectory),
    ...createSandboxTools(workingDirectory),
    ...createCompressTools(workingDirectory),
  ].find((tool) => tool.name === t.name);
  if (projectTool) return { ...t, ...(projectTool as unknown as ToolDef) };
  const memTool = createMemTools(workingDirectory).find((def) => def.name === t.name);
  return memTool ? (memTool as unknown as ToolDef) : t;
}

/** Build an in-process MCP server whose tool handlers receive the given session context. */
export function createOmcToolsServer(context?: OmcToolContext) {
  const server = createSdkMcpServer({
    name: "t",
    version: "1.0.0",
    tools: []
  });

  // ListTools reads a registered tool's description on every request. A tool with describe() changes while the server
  // runs (ssh_exec lists the hosts of the registry), so keep description a getter instead of a string from startup.
  for (const t of toolsForDirectory(context?.workingDirectory)) {
    const def = bindToSession(t, context);
    const registered = server.instance.registerTool(
      def.name,
      {
        description: def.description,
        inputSchema: def.schema as Parameters<typeof tool>[2],
        ...(def._meta ? { _meta: def._meta } : {}),
      },
      async (args: unknown) => {
        // A call without its own workingDirectory writes from the session directory.
        const workingDirectory = workingDirectoryOf(args) ?? context?.workingDirectory;
        const call = () => def.handler(args, context);
        return await (workingDirectory === undefined ? call() : withWriteOrigin(resolve(workingDirectory), call));
      }
    );
    const describe = def.describe;
    if (describe) {
      Object.defineProperty(registered, 'description', {
        get: () => describe(),
        enumerable: true,
        configurable: true,
      });
    }
  }
  return server;
}

/**
 * In-process MCP server exposing all OMC custom tools
 *
 * Tools will be available as mcp__t__<tool_name>.
 * Tools in disabled groups (via OMC_DISABLE_TOOLS) are excluded at startup.
 */
export const omcToolsServer = createOmcToolsServer({ workingDirectory: process.cwd() });

/** One in-process server per target project, so a session in another project does not query the host cwd. */
export const MAX_CACHED_OMC_TOOL_SERVERS = 32;
const sessionToolsServers = new Map<string, ReturnType<typeof createOmcToolsServer>>([
  [resolve(process.cwd()), omcToolsServer]
]);

/** The in-process server bound to a session's captured working directory (shared per directory). */
export function getOmcToolsServerForWorkingDirectory(workingDirectory: string) {
  const key = resolve(workingDirectory);
  const cached = sessionToolsServers.get(key);
  if (cached !== undefined) {
    // Refresh LRU position so active working directories stay cached.
    sessionToolsServers.delete(key);
    sessionToolsServers.set(key, cached);
    return cached;
  }
  const server = createOmcToolsServer({ workingDirectory: key });
  sessionToolsServers.set(key, server);
  if (sessionToolsServers.size > MAX_CACHED_OMC_TOOL_SERVERS) {
    const oldest = sessionToolsServers.keys().next().value;
    if (oldest !== undefined) sessionToolsServers.delete(oldest);
  }
  return server;
}

/** Async callers share the same eagerly constructed ESM singleton for the host working directory. */
export async function getOmcToolsServer() {
  return omcToolsServer;
}

/**
 * Tool names in MCP format for allowedTools configuration.
 * Only includes tools that are enabled (not disabled via OMC_DISABLE_TOOLS).
 */
export const omcToolNames = enabledTools.map(t => `mcp__t__${t.name}`);

// Tools the host must confirm on every call (_meta anthropic/requiresUserInteraction). A session never pre-approves them.
const userConfirmedToolNames = new Set(
  enabledTools.filter(t => t._meta?.['anthropic/requiresUserInteraction'] === true).map(t => `mcp__t__${t.name}`),
);

// Build a map from MCP tool name to category for efficient lookup
// Built from allTools so getOmcToolNames() category filtering works correctly
const toolCategoryMap = new Map<string, ToolCategory>(
  allTools.map(t => [`mcp__t__${t.name}`, t.category!])
);

interface ToolNameFilterOptions {
  includeLsp?: boolean;
  includeAst?: boolean;
  includePython?: boolean;
  includeSkills?: boolean;
  includeState?: boolean;
  includeNotepad?: boolean;
  includeMemory?: boolean;
  includeTrace?: boolean;
  includeInterop?: boolean;
  includeSharedMemory?: boolean;
  includeDeepinit?: boolean;
  includeWiki?: boolean;
  includeTaskList?: boolean;
  includeAgentResult?: boolean;
  includeReportMetric?: boolean;
  includeOutput?: boolean;
  includeRecall?: boolean;
  includeDesktop?: boolean;
  includeWish?: boolean;
}

function getExcludedCategories(options?: ToolNameFilterOptions): Set<ToolCategory> {
  const {
    includeLsp = true,
    includeAst = true,
    includePython = true,
    includeSkills = true,
    includeState = true,
    includeNotepad = true,
    includeMemory = true,
    includeTrace = true,
    includeInterop = true,
    includeSharedMemory = true,
    includeDeepinit = true,
    includeWiki = true,
    includeTaskList = true,
    includeAgentResult = true,
    includeReportMetric = true,
    includeOutput = true,
    includeRecall = true,
    includeDesktop = true,
    includeWish = true,
  } = options || {};

  const excludedCategories = new Set<ToolCategory>();
  if (!includeLsp) excludedCategories.add(TOOL_CATEGORIES.LSP);
  if (!includeAst) excludedCategories.add(TOOL_CATEGORIES.AST);
  if (!includePython) excludedCategories.add(TOOL_CATEGORIES.PYTHON);
  if (!includeSkills) excludedCategories.add(TOOL_CATEGORIES.SKILLS);
  if (!includeState) excludedCategories.add(TOOL_CATEGORIES.STATE);
  if (!includeNotepad) excludedCategories.add(TOOL_CATEGORIES.NOTEPAD);
  if (!includeMemory) excludedCategories.add(TOOL_CATEGORIES.MEMORY);
  if (!includeTrace) excludedCategories.add(TOOL_CATEGORIES.TRACE);
  if (!includeInterop) excludedCategories.add(TOOL_CATEGORIES.INTEROP);
  if (!includeSharedMemory) excludedCategories.add(TOOL_CATEGORIES.SHARED_MEMORY);
  if (!includeDeepinit) excludedCategories.add(TOOL_CATEGORIES.DEEPINIT);
  if (!includeWiki) excludedCategories.add(TOOL_CATEGORIES.WIKI);
  if (!includeTaskList) excludedCategories.add(TOOL_CATEGORIES.TASK_LIST);
  if (!includeAgentResult) excludedCategories.add(TOOL_CATEGORIES.AGENT_RESULT);
  if (!includeReportMetric) excludedCategories.add(TOOL_CATEGORIES.REPORT_METRIC);
  if (!includeOutput) excludedCategories.add(TOOL_CATEGORIES.OUTPUT);
  if (!includeRecall) excludedCategories.add(TOOL_CATEGORIES.RECALL);
  if (!includeDesktop) excludedCategories.add(TOOL_CATEGORIES.DESKTOP);
  if (!includeReportMetric) excludedCategories.add(TOOL_CATEGORIES.REPORT_METRIC);
  if (!includeWish) excludedCategories.add(TOOL_CATEGORIES.WISH);
  return excludedCategories;
}

function filterToolNames(
  names: string[],
  categoriesByName: Map<string, ToolCategory>,
  options?: ToolNameFilterOptions,
): string[] {
  const excludedCategories = getExcludedCategories(options);
  if (excludedCategories.size === 0) return [...names];

  return names.filter(name => {
    const category = categoriesByName.get(name);
    return !category || !excludedCategories.has(category);
  });
}

/**
 * Get tool names filtered by category.
 * Uses category metadata instead of string heuristics.
 */
export function getOmcToolNames(options?: ToolNameFilterOptions): string[] {
  return filterToolNames(omcToolNames, toolCategoryMap, options);
}

/** The names of getOmcToolNames that an SDK session may pre-approve: tools the host confirms on each call are left out. */
export function getPreApprovableOmcToolNames(options?: ToolNameFilterOptions): string[] {
  return getOmcToolNames(options).filter(name => !userConfirmedToolNames.has(name));
}

/**
 * Test-only helper for deterministic category-filter verification independent of env startup state.
 */
export function _getAllToolNamesForTests(options?: ToolNameFilterOptions): string[] {
  const allToolNames = allTools.map(t => `mcp__t__${t.name}`);
  return filterToolNames(allToolNames, toolCategoryMap, options);
}
