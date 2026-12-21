/**
 * OMC Tools Server - In-process MCP server for custom tools
 *
 * Exposes the tools of the standalone registry (tool-registry.ts), plus the interop tools when
 * OMC_INTEROP_TOOLS_ENABLED=1, via the Claude Agent SDK's createSdkMcpServer helper for local
 * Node.js Agent SDK integrations. This is not a VS Code extension host or CI runner by itself.
 */

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { resolve } from "path";
import { getInteropTools } from "../interop/mcp-bridge.js";
import { createSshTools } from "../tools/ssh-tools.js";
import { TOOL_CATEGORIES, type ToolCategory } from "../constants/index.js";
import { allTools as registryTools } from "./tool-registry.js";
import { filterDisabledTools, tagCategory } from "./disable-tools.js";
export { DISABLE_TOOLS_GROUP_MAP, parseDisabledGroups } from "./disable-tools.js";

// Type for our tool definitions
interface ToolDef {
  name: string;
  description: string;
  describe?: () => string;
  category?: ToolCategory;
  schema: Record<string, unknown>;
  handler: (args: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
}


// Aggregate all custom tools with category metadata (full list, unfiltered)
const interopToolsEnabled = process.env.OMC_INTEROP_TOOLS_ENABLED === '1';
const interopTools: ToolDef[] = interopToolsEnabled
  ? tagCategory(getInteropTools() as unknown as ToolDef[], TOOL_CATEGORIES.INTEROP)
  : [];

// The standalone registry's tools, with their categories and the OMC_TASK_LIST opt-in, come first.
const allTools: ToolDef[] = [
  ...(registryTools as unknown as ToolDef[]),
  ...interopTools,
];

// Read OMC_DISABLE_TOOLS once at startup and filter tools accordingly
const enabledTools: ToolDef[] = filterDisabledTools(allTools);

function createServer(tools: ToolDef[]) {
  const server = createSdkMcpServer({
    name: "t",
    version: "1.0.0",
    tools: []
  });

  // ListTools reads a registered tool's description on every request. A tool with describe() changes while the server
  // runs (ssh_exec lists the hosts of the registry), so keep description a getter instead of a string from startup.
  for (const t of tools) {
    const registered = server.instance.tool(
      t.name,
      t.describe?.() ?? t.description,
      t.schema as Parameters<typeof tool>[2],
      async (args: unknown) => await t.handler(args)
    );
    const describe = t.describe;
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
export const omcToolsServer = createServer(enabledTools);

/**
 * A server bound to a session's working directory. The shared singleton uses the process working directory; a session
 * for another project reads that project's ssh host registry instead of the process working directory's registry.
 */
export function createOmcToolsServer(workingDirectory?: string) {
  if (workingDirectory === undefined || resolve(workingDirectory) === resolve(process.cwd())) {
    return omcToolsServer;
  }
  const ssh = createSshTools(workingDirectory) as unknown as ToolDef[];
  const tools = enabledTools.map((t) => (t.name === 'ssh_exec' && ssh[0] ? { ...t, ...ssh[0] } : t));
  return createServer(tools);
}

/** Async callers share the same eagerly constructed ESM singleton. */
export async function getOmcToolsServer() {
  return omcToolsServer;
}

/**
 * Tool names in MCP format for allowedTools configuration.
 * Only includes tools that are enabled (not disabled via OMC_DISABLE_TOOLS).
 */
export const omcToolNames = enabledTools.map(t => `mcp__t__${t.name}`);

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

/**
 * Test-only helper for deterministic category-filter verification independent of env startup state.
 */
export function _getAllToolNamesForTests(options?: ToolNameFilterOptions): string[] {
  const allToolNames = allTools.map(t => `mcp__t__${t.name}`);
  return filterToolNames(allToolNames, toolCategoryMap, options);
}
