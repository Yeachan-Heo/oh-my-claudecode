/**
 * Tool Registry and MCP Server Creation
 *
 * This module exports all custom tools and provides helpers
 * for creating MCP servers with the Claude Agent SDK.
 */
import { z } from 'zod';
import { lspTools } from './lsp-tools.js';
import { astTools } from './ast-tools.js';
import { pythonReplTool } from './python-repl/index.js';
import { taskListTool } from './task-list-tools.js';
import { agentResultTool } from './agent-result-tools.js';
import { reportMetricTool } from './report-metric-tools.js';
import { repoMapTool } from './repo-map-tools.js';
import { agentYieldTool } from './agent-yield-tools.js';
import { askLaterTool, wishCaptureTool } from './wish-tools.js';
import { outputTools } from './output-tools.js';
import { recallTools } from './recall-tools.js';
import { zodToJsonSchema } from './zod-json-schema.js';
import { buildDefaultOnTools, buildOptInTools, outputToolsEnabled } from './opt-in-tools.js';
import { desktopTools, desktopToolsEnabled } from './desktop/index.js';
export { lspTools } from './lsp-tools.js';
export { astTools } from './ast-tools.js';
export { pythonReplTool } from './python-repl/index.js';
/**
 * All custom tools available in the system
 */
export const allCustomTools = [
    ...lspTools,
    ...astTools,
    pythonReplTool,
    // Default-on document tools go before the task-list entry, which must stay last (src/__tests__/task-list-tool.test.ts).
    ...buildDefaultOnTools(process.env),
    // Opt-in, as in the MCP registries (src/mcp/tool-registry.ts, src/mcp/omc-tools-server.ts): the task-list tool is part of this
    // aggregate only when OMC_TASK_LIST=1 is set when the module loads. Without it the array is what it was.
    ...(process.env.OMC_TASK_LIST === '1' ? [taskListTool] : []),
    // Opt-in, as the task-list tool above: the agent-result tool is part of this aggregate only when OMC_AGENT_RESULT=1 is set when the module loads.
    ...(process.env.OMC_AGENT_RESULT === '1' ? [agentResultTool] : []),
    // Opt-in: repo_map is part of this aggregate only when OMC_REPO_MAP=1 is set when the module loads.
    ...(process.env.OMC_REPO_MAP === '1' ? [repoMapTool] : []),
    // Opt-in, as the agent-result tool above: the agent_yield tool is part of this aggregate only when OMC_AGENT_YIELD=1 is set when the module loads.
    ...(process.env.OMC_AGENT_YIELD === '1' ? [agentYieldTool] : []),
    // The report_metric tool joins the aggregate only when OMC_REPORT_METRIC=1 is set when the module loads, as the agent-result tool does.
    ...(process.env.OMC_REPORT_METRIC === '1' ? [reportMetricTool] : []),
    // Opt-in with OMC_WISHLIST=1, as in the MCP registries: the wish and ask tools are part of this aggregate only when set at load.
    ...(process.env.OMC_WISHLIST === '1'
        ? [wishCaptureTool, askLaterTool]
        : []),
    // Opt-in: the output tools are part of this aggregate with OMC_OUTPUT_INDEX=1 or the sandbox-run group, as in the MCP registry.
    ...(outputToolsEnabled(process.env) ? outputTools : []),
    // Opt-in: the recall tool is part of this aggregate only when OMC_RECALL_SEARCH=1 is set when the module loads.
    ...(process.env.OMC_RECALL_SEARCH === '1' ? recallTools : []),
    // Opt-in groups (OMC_ENABLE_TOOLS): empty unless a group is named. The custom group is standalone-only (buildCustomTools).
    ...buildOptInTools(process.env),
    // Opt-in, as the task-list tool above: the desktop tools are part of this aggregate only when OMC_DESKTOP=1 is set.
    ...(desktopToolsEnabled() ? desktopTools : []),
];
/**
 * Get tools by category
 */
export function getToolsByCategory(category) {
    switch (category) {
        case 'lsp':
            return lspTools;
        case 'ast':
            return astTools;
        case 'all':
            return allCustomTools;
    }
}
/**
 * Create a Zod schema object from a tool's schema definition
 */
export function createZodSchema(schema) {
    return z.object(schema);
}
/**
 * Convert our tool definitions to SDK format
 */
export function toSdkToolFormat(tool) {
    const jsonSchema = zodToJsonSchema(tool.schema);
    return {
        name: tool.name,
        description: tool.description,
        inputSchema: jsonSchema
    };
}
