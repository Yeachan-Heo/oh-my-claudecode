/**
 * Tool Registry for the Standalone MCP Server
 *
 * Single source of truth for the tool surface exposed by standalone-server.ts.
 * Extracted here so tests can import the same aggregation path without triggering
 * server-side effects (Server construction, transport startup, process.exit hooks).
 *
 * AST tools (ast_grep_search, ast_grep_replace) gracefully degrade at *runtime*
 * when @ast-grep/napi is unavailable — they are always present in the registry
 * but return a helpful error message instead of results.
 *
 * Team runtime tools (omc_run_team_start, omc_run_team_status) are intentionally
 * excluded: they live in the separate "team" MCP server (bridge/team-mcp.cjs).
 */

import { lspTools } from '../tools/lsp-tools.js';
import { astTools } from '../tools/ast-tools.js';
// IMPORTANT: Import from tool.js, NOT index.js!
// tool.js exports pythonReplTool with wrapped handler returning { content: [...] }
// index.js exports pythonReplTool with raw handler returning string
import { pythonReplTool } from '../tools/python-repl/tool.js';
import { stateTools } from '../tools/state-tools.js';
import { notepadTools } from '../tools/notepad-tools.js';
import { memoryTools } from '../tools/memory-tools.js';
import { memoryEntryTool } from '../tools/memory-entry.js';
import { memorySaveTool } from '../tools/memory-save.js';
import { traceTools } from '../tools/trace-tools.js';
import { sharedMemoryTools } from '../tools/shared-memory-tools.js';
import { deepinitManifestTool } from '../tools/deepinit-manifest.js';
import { wikiToolsFor } from '../tools/wiki-tools.js';
import { wikiGraphTools } from '../tools/wiki-graph-tools.js';
import { memoryGuardTools } from '../tools/memory-guard-tools.js';
import { mediaMemoryTools } from '../tools/media-memory-tools.js';
import { memoryUtilityTools } from '../tools/memory-utility-tools.js';
import { externalMemoryToolsFor } from '../tools/external-memory-tools.js';
import { skillsTools } from '../tools/skills-tools.js';
import { taskListTool } from '../tools/task-list-tools.js';
import { agentResultTool } from '../tools/agent-result-tools.js';
import { reportMetricTool } from '../tools/report-metric-tools.js';
import { repoMapTool } from '../tools/repo-map-tools.js';
import { semanticSearchTool } from '../tools/semantic-tools.js';
import { semanticIndexEnabled } from '../features/semantic-index/config.js';
import { agentYieldTool } from '../tools/agent-yield-tools.js';
import { askLaterTool, wishCaptureTool } from '../tools/wish-tools.js';
import { outputTools } from '../tools/output-tools.js';
import { recallTools } from '../tools/recall-tools.js';
import { stuckReportTool } from '../tools/stuck-tools.js';
import { sessionResumeTool } from '../tools/session-history-tools.js';
import { isSharedMemoryEnabled } from '../lib/shared-memory.js';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { TOOL_CATEGORIES, type ToolCategory } from '../constants/index.js';
import { filterDisabledTools, filterOnlyTools, parseOnlyTools, tagCategory } from './disable-tools.js';
import { ClientRoots, inCallDirectory, resolveCallDirectory } from './client-project.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { OPT_IN_GROUPS } from '../../scripts/lib/tool-groups.mjs';
import { getCustomTools } from '../tools/custom/state.js';
import { buildCustomTools, buildDefaultOnTools, buildOptInTools, outputToolsEnabled, type OptInEnv } from '../tools/opt-in-tools.js';
import { extManagerTools, getExtTools } from './ext-manager.js';
import { isExtManagerEnabled } from '../installer/mcp-registry.js';
import { musicGenerateTool, videoGenerateTool } from '../tools/media/tool.js';
import { skillMcpTools } from './skill-mcp.js';
import { z } from 'zod';
import { zodToJsonSchema } from '../tools/zod-json-schema.js';
import type { ToolMeta } from '../tools/types.js';
import { desktopTools, desktopToolsEnabled } from '../tools/desktop/index.js';

/** Minimal tool definition shape shared across all tool families. */
export interface ToolDef {
  name: string;
  description: string;
  /**
   * The description that changes while the server runs. ListTools calls it on each request and falls back to
   * `description`. The field stays a plain string so the tool can be copied by spread (tagCategory).
   */
  describe?: () => string;
  category?: ToolCategory;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  _meta?: ToolMeta;
  schema: z.ZodRawShape | z.ZodObject<z.ZodRawShape>;
  /** A raw JSON Schema for a tool proxied from another server. ListTools sends it instead of schema. */
  inputSchema?: Record<string, unknown>;
  handler: (
    args: unknown,
    options?: { signal?: AbortSignal },
  ) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
}

/**
 * All tools exposed by the standalone server, in registration order. The environment is passed in so tests can build
 * the list for any setting without changing process.env.
 */
export function buildAllTools(env: OptInEnv = process.env): ToolDef[] {
  return [
    ...tagCategory(lspTools as unknown as ToolDef[], TOOL_CATEGORIES.LSP),
    ...tagCategory(astTools as unknown as ToolDef[], TOOL_CATEGORIES.AST),
    { ...(pythonReplTool as unknown as ToolDef), category: TOOL_CATEGORIES.PYTHON },
    ...tagCategory(stateTools as unknown as ToolDef[], TOOL_CATEGORIES.STATE),
    ...tagCategory(notepadTools as unknown as ToolDef[], TOOL_CATEGORIES.NOTEPAD),
    ...tagCategory(memoryTools as unknown as ToolDef[], TOOL_CATEGORIES.MEMORY),
    // Opt-in: memory_save and memory_entry are registered only when OMC_MEMORY=1 is set when the server starts.
    ...(memorySwitch('memory', env)
      ? tagCategory([memorySaveTool, memoryEntryTool] as unknown as ToolDef[], TOOL_CATEGORIES.MEMORY)
      : []),
    // Opt-in: the memory conflict tool is registered only when OMC_MEMORY_GUARD=1 is set when the server starts.
    ...(env.OMC_MEMORY_GUARD === '1'
      ? tagCategory(memoryGuardTools as unknown as ToolDef[], TOOL_CATEGORIES.MEMORY)
      : []),
    // Opt-in: the memory_feedback tool is registered only when OMC_MEMORY_UTILITY=1 is set when the server starts.
    ...(env.OMC_MEMORY_UTILITY === '1'
      ? tagCategory(memoryUtilityTools as unknown as ToolDef[], TOOL_CATEGORIES.MEMORY)
      : []),
    // Opt-in: the external memory tools exist only when OMC_MEMORY_EXTERNAL_CONFIG names a valid configuration.
    ...tagCategory(externalMemoryToolsFor(env) as unknown as ToolDef[], TOOL_CATEGORIES.MEMORY),
    // Opt-in: the media memory recall tool exists only when OMC_MEDIA_MEMORY=1 is set when the server starts.
    ...(env.OMC_MEDIA_MEMORY === '1'
      ? tagCategory(mediaMemoryTools as unknown as ToolDef[], TOOL_CATEGORIES.MEDIA)
      : []),
    ...tagCategory(traceTools as unknown as ToolDef[], TOOL_CATEGORIES.TRACE),
    // Opt-out: agents.sharedMemory.enabled=false in the OMC config leaves the shared_memory_* tools out when the server starts.
    ...(isSharedMemoryEnabled()
      ? tagCategory(sharedMemoryTools as unknown as ToolDef[], TOOL_CATEGORIES.SHARED_MEMORY)
      : []),
    { ...(deepinitManifestTool as unknown as ToolDef), category: TOOL_CATEGORIES.DEEPINIT },
    // Opt-in: the graph-mode wiki tools and the relations argument of wiki_ingest need OMC_WIKI_GRAPH=1 at server start.
    // The index and history tools follow their memory switches, so OMC_MEMORY=1 turns both on (scripts/lib/memory-switch.cjs).
    ...tagCategory(
      [
        ...wikiToolsFor(env.OMC_WIKI_GRAPH === '1', memorySwitch('index', env), Boolean(env.OMC_EMBED_URL), memorySwitch('history', env), env.OMC_WIKI_CLAIMS === '1'),
        ...(env.OMC_WIKI_GRAPH === '1' ? wikiGraphTools : []),
      ] as unknown as ToolDef[],
      TOOL_CATEGORIES.WIKI,
    ),
    ...tagCategory(skillsTools as unknown as ToolDef[], TOOL_CATEGORIES.SKILLS),
    // Opt-in: the task-list tool is registered only when OMC_TASK_LIST=1 is set when the server starts.
    ...(env.OMC_TASK_LIST === '1'
      ? [{ ...(taskListTool as unknown as ToolDef), category: TOOL_CATEGORIES.TASK_LIST }]
      : []),
    // Opt-in: the agent-result tool is registered only when OMC_AGENT_RESULT=1 is set when the server starts.
    ...(env.OMC_AGENT_RESULT === '1'
      ? [{ ...(agentResultTool as unknown as ToolDef), category: TOOL_CATEGORIES.AGENT_RESULT }]
      : []),
    // Opt-in: the desktop tools are registered only when OMC_DESKTOP=1 is set when the server starts.
    ...(desktopToolsEnabled(env) ? (desktopTools as unknown as ToolDef[]) : []),
    // Opt-in: the repo_map tool is registered only when OMC_REPO_MAP=1 is set when the server starts.
    ...(env.OMC_REPO_MAP === '1'
      ? [{ ...(repoMapTool as unknown as ToolDef), category: TOOL_CATEGORIES.REPO_MAP }]
      : []),
    // Opt-in: the report_metric tool is registered only when OMC_REPORT_METRIC=1 is set when the server starts.
    ...(env.OMC_REPORT_METRIC === '1'
      ? [{ ...(reportMetricTool as unknown as ToolDef), category: TOOL_CATEGORIES.REPORT_METRIC }]
      : []),
    // Opt-in: the agent_yield tool is registered only when OMC_AGENT_YIELD=1 is set when the server starts.
    ...(env.OMC_AGENT_YIELD === '1'
      ? [{ ...(agentYieldTool as unknown as ToolDef), category: TOOL_CATEGORIES.AGENT }]
      : []),
    // Opt-in: the semantic_search tool is registered only when OMC_SEMANTIC_INDEX=1 is set when the server starts.
    ...(semanticIndexEnabled(env)
      ? [{ ...(semanticSearchTool as unknown as ToolDef), category: TOOL_CATEGORIES.SEMANTIC }]
      : []),
    // Opt-in: the wish and ask tools are registered only when OMC_WISHLIST=1 is set when the server starts.
    ...(env.OMC_WISHLIST === '1'
      ? [
        { ...(wishCaptureTool as unknown as ToolDef), category: TOOL_CATEGORIES.WISH },
        { ...(askLaterTool as unknown as ToolDef), category: TOOL_CATEGORIES.WISH },
      ]
      : []),
    // Opt-in: the extension manager and the tools it has enabled are registered only when OMC_EXT_MANAGER=1 is set when the server starts.
    ...(isExtManagerEnabled(env)
      ? tagCategory([...extManagerTools, ...getExtTools()], TOOL_CATEGORIES.EXT)
      : []),
    // Opt-in: the skill MCP tools are registered only when OMC_SKILL_MCP=1 is set when the server starts.
    ...(env.OMC_SKILL_MCP === '1' ? tagCategory(skillMcpTools, TOOL_CATEGORIES.SKILL_MCP) : []),
    // Opt-in: the output tools are registered with OMC_OUTPUT_INDEX=1 or the sandbox-run group when the server starts.
    ...(outputToolsEnabled(env)
      ? tagCategory(outputTools as unknown as ToolDef[], TOOL_CATEGORIES.OUTPUT)
      : []),
    // Opt-in: the recall tool is registered only when OMC_RECALL_SEARCH=1, or OMC_MEMORY=1 while it is unset, when the server starts.
    ...(memorySwitch('recallSearch', env)
      ? tagCategory(recallTools as unknown as ToolDef[], TOOL_CATEGORIES.RECALL)
      : []),
    // Opt-in: the report_stuck tool is registered only when OMC_REPORT_STUCK=1 is set when the server starts.
    ...(env.OMC_REPORT_STUCK === '1'
      ? [{ ...(stuckReportTool as unknown as ToolDef), category: TOOL_CATEGORIES.STUCK_REPORT }]
      : []),
    // Opt-in: session_resume is registered only when OMC_COMPACT_STATE=1 is set when the server starts (the session journal).
    ...(env.OMC_COMPACT_STATE === '1'
      ? tagCategory([sessionResumeTool] as unknown as ToolDef[], TOOL_CATEGORIES.OUTPUT)
      : []),
    // Opt-in groups (OMC_ENABLE_TOOLS): off unless named.
    ...buildOptInTools(env),
    ...buildDefaultOnTools(env),
    ...buildCustomTools(env),
  ];
}

/**
 * The tools the standalone server lists and calls. Without OMC_ONLY_TOOLS these are all the built-in tools. With it, only the
 * tools of the named group remain, and each call of them runs in its own directory (client-project.ts). An unknown group throws,
 * so a server started with it does not start. The environment, the start directory and the client's roots are passed in so tests can
 * build the list for any setting without changing process.env or the working directory.
 */
export function standaloneTools(env: OptInEnv = process.env, startDirectory?: string, roots: ClientRoots = new ClientRoots()): ToolDef[] {
  const group = parseOnlyTools(env.OMC_ONLY_TOOLS);
  const built = buildAllTools(group === undefined ? env : onlyToolsEnv(env));
  const tools = filterOnlyTools(built, group);
  if (group === undefined) return tools;
  const start = startDirectory ?? process.cwd();
  return tools.map((tool) => bindToCallDirectory(tool, env, start, roots));
}

/**
 * A tool of the memory group, run in the directory of its call. The directory is settled when the call starts, from the client's roots
 * (client-project.ts); a call whose directory is refused is answered with the reason. The workingDirectory of the call is replaced, so
 * it cannot move the call to another directory.
 */
function bindToCallDirectory(tool: ToolDef, env: OptInEnv, startDirectory: string, roots: ClientRoots): ToolDef {
  return {
    ...tool,
    handler: async (args, options) => {
      const requested = typeof args === 'object' && args !== null ? (args as { workingDirectory?: unknown }).workingDirectory : undefined;
      const directory = await resolveCallDirectory(
        env,
        startDirectory,
        roots,
        typeof requested === 'string' && requested !== '' ? requested : undefined,
      );
      if (!directory.ok) {
        return { content: [{ type: 'text' as const, text: `Memory refused: ${directory.reason}` }], isError: true };
      }
      const input = { ...(typeof args === 'object' && args !== null ? args : {}), workingDirectory: directory.directory };
      return inCallDirectory(directory.directory, () => (options === undefined ? tool.handler(input) : tool.handler(input, options)));
    },
  };
}

/** A named group is made of memory tools, so it turns the memory switch on unless the environment sets it. */
function onlyToolsEnv(env: OptInEnv): OptInEnv {
  return memorySwitchUnset(env) ? { ...env, OMC_MEMORY: '1' } : env;
}

/** OMC_MEMORY is unset or blank, which memorySwitch reads the same way. */
function memorySwitchUnset(env: OptInEnv): boolean {
  const value = env.OMC_MEMORY;
  return value === undefined || value.trim() === '';
}

/**
 * Prepares this process for the group named in OMC_ONLY_TOOLS. standalone-server.ts calls it at start, before it builds the list;
 * importing this module does not. The handlers read process.env, so the memory switch is set there too. The Windows executable search
 * is hardened, because a call of the group may run git by its bare name. The working directory is never changed: each call runs in
 * its own directory (client-project.ts).
 */
export function prepareOnlyToolsProcess(env: OptInEnv = process.env): void {
  if (parseOnlyTools(env.OMC_ONLY_TOOLS) === undefined) return;
  if (memorySwitchUnset(env)) env.OMC_MEMORY = '1';
  hardenWindowsExeSearch();
}

/** All tools of the standalone server, read from process.env when the module loads. */
export const allTools: ToolDef[] = standaloneTools();

/** The group selectors: the registry reads them, but they are not switches, so the probe below never sets them. */
const GROUP_SELECTORS = new Set(['OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS']);

/**
 * Names of the built-in tools: every opt-in group, the switch-gated tools included, the loaded custom tools left out.
 * A custom tool may not take one of these names.
 *
 * The switches are not listed by hand. The registry is built with every OMC_ key it reads set to 1: a pass that reads a
 * key not set yet sets it and builds again, until a pass reads no new key. So a switch the registry reads is reserved as
 * soon as it exists.
 */
export function builtinToolNames(): Set<string> {
  const env: Record<string, string> = { OMC_ENABLE_TOOLS: OPT_IN_GROUPS.join(',') };
  for (;;) {
    const read = new Set<string>();
    buildAllTools(
      new Proxy(env, {
        get: (target, key) => {
          if (typeof key === 'string' && key.startsWith('OMC_')) read.add(key);
          return Reflect.get(target, key);
        },
      }),
    );
    const unset = [...read].filter((key) => !(key in env) && !GROUP_SELECTORS.has(key));
    if (unset.length === 0) break;
    for (const key of unset) env[key] = '1';
  }
  const custom = new Set(getCustomTools().map((tool) => tool.name));
  const names = new Set(buildAllTools(env).map((tool) => tool.name).filter((name) => !custom.has(name)));
  // agents.sharedMemory.enabled=false leaves these tools out of buildAllTools, but their names stay reserved.
  for (const tool of sharedMemoryTools) names.add(tool.name);
  // The media tools are registered only with a configured provider, which no switch turns on; their names stay reserved.
  for (const tool of [videoGenerateTool, musicGenerateTool]) names.add(tool.name);
  return names;
}

/** Tools currently enabled for standalone ListTools after OMC_DISABLE_TOOLS filtering. */
export function getEnabledTools(envValue?: string, tools: ToolDef[] = allTools): ToolDef[] {
  return filterDisabledTools(tools, envValue);
}

/** The exact payload returned by the ListTools MCP handler. */
export interface ListToolsEntry {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[] };
  annotations?: ToolDef['annotations'];
  _meta?: ToolMeta;
}

/**
 * Build the ListTools response payload exactly as standalone-server.ts sends it.
 * Tests call this directly to exercise the same code path as the live server.
 */
export function buildListToolsResponse(envValue?: string, tools: ToolDef[] = allTools): { tools: ListToolsEntry[] } {
  return {
    tools: getEnabledTools(envValue, tools).map((tool) => ({
      name: tool.name,
      description: tool.describe?.() ?? tool.description,
      inputSchema: (tool.inputSchema ?? zodToJsonSchema(tool.schema)) as ListToolsEntry['inputSchema'],
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      ...(tool._meta ? { _meta: tool._meta } : {}),
    })),
  };
}
