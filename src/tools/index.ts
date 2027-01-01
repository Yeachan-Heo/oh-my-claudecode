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
import { memoryEntryTool } from './memory-entry.js';
import { memorySaveTool } from './memory-save.js';
import { zodToJsonSchema } from './zod-json-schema.js';
import { buildDefaultOnTools, buildOptInTools, outputToolsEnabled } from './opt-in-tools.js';
import { desktopTools, desktopToolsEnabled } from './desktop/index.js';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';

export { lspTools } from './lsp-tools.js';
export { astTools } from './ast-tools.js';
export { pythonReplTool } from './python-repl/index.js';

/**
 * Generic tool definition type
 */
export interface GenericToolDefinition {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  handler: (args: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }> }>;
}

/**
 * All custom tools available in the system
 */
export const allCustomTools: GenericToolDefinition[] = [
  ...lspTools as unknown as GenericToolDefinition[],
  ...astTools as unknown as GenericToolDefinition[],
  pythonReplTool as unknown as GenericToolDefinition,
  // Default-on document tools go before the task-list entry, which must stay last (src/__tests__/task-list-tool.test.ts).
  ...(buildDefaultOnTools(process.env) as unknown as GenericToolDefinition[]),
  // Opt-in, as in the MCP registries (src/mcp/tool-registry.ts, src/mcp/omc-tools-server.ts): the task-list tool is part of this
  // aggregate only when OMC_TASK_LIST=1 is set when the module loads. Without it the array is what it was.
  ...(process.env.OMC_TASK_LIST === '1' ? [taskListTool as unknown as GenericToolDefinition] : []),
  // Opt-in, as the task-list tool above: the agent-result tool is part of this aggregate only when OMC_AGENT_RESULT=1 is set when the module loads.
  ...(process.env.OMC_AGENT_RESULT === '1' ? [agentResultTool as unknown as GenericToolDefinition] : []),
  // Opt-in: repo_map is part of this aggregate only when OMC_REPO_MAP=1 is set when the module loads.
  ...(process.env.OMC_REPO_MAP === '1' ? [repoMapTool as unknown as GenericToolDefinition] : []),
  // Opt-in, as the agent-result tool above: the agent_yield tool is part of this aggregate only when OMC_AGENT_YIELD=1 is set when the module loads.
  ...(process.env.OMC_AGENT_YIELD === '1' ? [agentYieldTool as unknown as GenericToolDefinition] : []),
  // The report_metric tool joins the aggregate only when OMC_REPORT_METRIC=1 is set when the module loads, as the agent-result tool does.
  ...(process.env.OMC_REPORT_METRIC === '1' ? [reportMetricTool as unknown as GenericToolDefinition] : []),
  // Opt-in with OMC_WISHLIST=1, as in the MCP registries: the wish and ask tools are part of this aggregate only when set at load.
  ...(process.env.OMC_WISHLIST === '1'
    ? [wishCaptureTool as unknown as GenericToolDefinition, askLaterTool as unknown as GenericToolDefinition]
    : []),
  // Opt-in: the output tools are part of this aggregate with OMC_OUTPUT_INDEX=1 or the sandbox-run group, as in the MCP registry.
  ...(outputToolsEnabled(process.env) ? outputTools as unknown as GenericToolDefinition[] : []),
  // Opt-in: the recall tool is part of this aggregate only when the recall search switch is on when the module loads (OMC_RECALL_SEARCH=1, or OMC_MEMORY=1 with it unset).
  ...(memorySwitch('recallSearch', process.env) ? recallTools as unknown as GenericToolDefinition[] : []),
  // Opt-in, as in the MCP registry: memory_save and memory_entry are part of this aggregate only when OMC_MEMORY=1 is set when the module loads.
  ...(memorySwitch('memory', process.env)
    ? [memorySaveTool, memoryEntryTool] as unknown as GenericToolDefinition[]
    : []),
  // Opt-in groups (OMC_ENABLE_TOOLS): empty unless a group is named. The custom group is standalone-only (buildCustomTools).
  ...(buildOptInTools(process.env) as unknown as GenericToolDefinition[]),
  // Opt-in, as the task-list tool above: the desktop tools are part of this aggregate only when OMC_DESKTOP=1 is set.
  ...(desktopToolsEnabled() ? (desktopTools as unknown as GenericToolDefinition[]) : []),
];

/**
 * Get tools by category
 */
export function getToolsByCategory(category: 'lsp' | 'ast' | 'all'): GenericToolDefinition[] {
  switch (category) {
    case 'lsp':
      return lspTools as unknown as GenericToolDefinition[];
    case 'ast':
      return astTools as unknown as GenericToolDefinition[];
    case 'all':
      return allCustomTools;
  }
}

/**
 * Create a Zod schema object from a tool's schema definition
 */
export function createZodSchema<T extends z.ZodRawShape>(schema: T): z.ZodObject<T> {
  return z.object(schema);
}

/**
 * Format for creating tools compatible with Claude Agent SDK
 */
export interface SdkToolFormat {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
  };
}

/**
 * Convert our tool definitions to SDK format
 */
export function toSdkToolFormat(tool: GenericToolDefinition): SdkToolFormat {
  const jsonSchema = zodToJsonSchema(tool.schema);

  return {
    name: tool.name,
    description: tool.description,
    inputSchema: jsonSchema
  };
}
