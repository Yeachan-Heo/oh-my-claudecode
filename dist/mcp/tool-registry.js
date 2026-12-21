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
import { traceTools } from '../tools/trace-tools.js';
import { sharedMemoryTools } from '../tools/shared-memory-tools.js';
import { deepinitManifestTool } from '../tools/deepinit-manifest.js';
import { wikiTools } from '../tools/wiki-tools.js';
import { skillsTools } from '../tools/skills-tools.js';
import { taskListTool } from '../tools/task-list-tools.js';
import { agentResultTool } from '../tools/agent-result-tools.js';
import { repoMapTool } from '../tools/repo-map-tools.js';
import { agentYieldTool } from '../tools/agent-yield-tools.js';
import { isSharedMemoryEnabled } from '../lib/shared-memory.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { filterDisabledTools, tagCategory } from './disable-tools.js';
import { buildOptInTools } from '../tools/opt-in-tools.js';
import { zodToJsonSchema } from '../tools/zod-json-schema.js';
import { desktopTools, desktopToolsEnabled } from '../tools/desktop/index.js';
/**
 * All tools exposed by the standalone server, in registration order. The environment is passed in so tests can build
 * the list for any setting without changing process.env.
 */
export function buildAllTools(env = process.env) {
    return [
        ...tagCategory(lspTools, TOOL_CATEGORIES.LSP),
        ...tagCategory(astTools, TOOL_CATEGORIES.AST),
        { ...pythonReplTool, category: TOOL_CATEGORIES.PYTHON },
        ...tagCategory(stateTools, TOOL_CATEGORIES.STATE),
        ...tagCategory(notepadTools, TOOL_CATEGORIES.NOTEPAD),
        ...tagCategory(memoryTools, TOOL_CATEGORIES.MEMORY),
        ...tagCategory(traceTools, TOOL_CATEGORIES.TRACE),
        // Opt-out: agents.sharedMemory.enabled=false in the OMC config leaves the shared_memory_* tools out when the server starts.
        ...(isSharedMemoryEnabled()
            ? tagCategory(sharedMemoryTools, TOOL_CATEGORIES.SHARED_MEMORY)
            : []),
        { ...deepinitManifestTool, category: TOOL_CATEGORIES.DEEPINIT },
        ...tagCategory(wikiTools, TOOL_CATEGORIES.WIKI),
        ...tagCategory(skillsTools, TOOL_CATEGORIES.SKILLS),
        // Opt-in: the task-list tool is registered only when OMC_TASK_LIST=1 is set when the server starts.
        ...(env.OMC_TASK_LIST === '1'
            ? [{ ...taskListTool, category: TOOL_CATEGORIES.TASK_LIST }]
            : []),
        // Opt-in: the agent-result tool is registered only when OMC_AGENT_RESULT=1 is set when the server starts.
        ...(env.OMC_AGENT_RESULT === '1'
            ? [{ ...agentResultTool, category: TOOL_CATEGORIES.AGENT_RESULT }]
            : []),
        // Opt-in: the desktop tools are registered only when OMC_DESKTOP=1 is set when the server starts.
        ...(desktopToolsEnabled(env) ? desktopTools : []),
        // Opt-in: the repo_map tool is registered only when OMC_REPO_MAP=1 is set when the server starts.
        ...(env.OMC_REPO_MAP === '1'
            ? [{ ...repoMapTool, category: TOOL_CATEGORIES.REPO_MAP }]
            : []),
        // Opt-in: the agent_yield tool is registered only when OMC_AGENT_YIELD=1 is set when the server starts.
        ...(env.OMC_AGENT_YIELD === '1'
            ? [{ ...agentYieldTool, category: TOOL_CATEGORIES.AGENT }]
            : []),
        // Opt-in groups (OMC_ENABLE_TOOLS): off unless named.
        ...buildOptInTools(env),
    ];
}
/** All tools of the standalone server, read from process.env when the module loads. */
export const allTools = buildAllTools();
/** Tools currently enabled for standalone ListTools after OMC_DISABLE_TOOLS filtering. */
export function getEnabledTools(envValue, tools = allTools) {
    return filterDisabledTools(tools, envValue);
}
/**
 * Build the ListTools response payload exactly as standalone-server.ts sends it.
 * Tests call this directly to exercise the same code path as the live server.
 */
export function buildListToolsResponse(envValue, tools = allTools) {
    return {
        tools: getEnabledTools(envValue, tools).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: zodToJsonSchema(tool.schema),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
        })),
    };
}
