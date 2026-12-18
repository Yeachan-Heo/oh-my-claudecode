/**
 * Request handling shared by the standalone MCP server on both SDK paths (1.x and, behind OMC_MCP_SDK=2, 2.x): the
 * tool list, the tool call, the python task policy and the capabilities. Each path only wires these into its server, so
 * the two stay byte-identical for the same tool list.
 */

import { buildListToolsResponse, getEnabledTools, type ToolDef } from './tool-registry.js';

export const PYTHON_TOOL_NAME = 'python_repl';

export interface StandaloneToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
}

/** The `tools/list` payload for the given tool list. */
export function listStandaloneTools(tools: ToolDef[]): { tools: ReturnType<typeof buildListToolsResponse>['tools'] } {
  return buildListToolsResponse(undefined, tools);
}

/** Runs one enabled tool. An unknown name, or a tool that throws, is an error result rather than a protocol error. */
export async function callStandaloneTool(tools: ToolDef[], name: string, args: unknown): Promise<StandaloneToolResult> {
  const tool = getEnabledTools(undefined, tools).find((candidate) => candidate.name === name);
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
}

/**
 * The task context for a call that runs as a task: a python `execute` with a session id. Other calls return undefined
 * and run as plain calls, as they do without the Tasks extension.
 */
export function pythonTaskContext(name: string, args: unknown): Record<string, unknown> | undefined {
  if (name !== PYTHON_TOOL_NAME || typeof args !== 'object' || args === null) return undefined;
  const { action, researchSessionID } = args as { action?: unknown; researchSessionID?: unknown };
  if (action !== 'execute' || typeof researchSessionID !== 'string' || researchSessionID.length === 0) return undefined;
  return { tool: name, researchSessionID };
}

/** The `interrupt` call that stops the python work of a cancelled task, in the session the task ran in. */
export async function interruptPythonTask(
  tools: ToolDef[],
  context: Record<string, unknown>,
): Promise<StandaloneToolResult> {
  return callStandaloneTool(tools, PYTHON_TOOL_NAME, {
    action: 'interrupt',
    researchSessionID: context.researchSessionID,
  });
}

/** Declared capabilities. `tools.listChanged` when the tool list can change while the server runs. */
export function standaloneCapabilities(options: { toolListChanged: boolean; resources: boolean }): {
  tools: { listChanged?: boolean };
  resources?: { listChanged?: boolean; subscribe?: boolean };
} {
  const tools = options.toolListChanged ? { listChanged: true } : {};
  return options.resources ? { tools, resources: {} } : { tools };
}
