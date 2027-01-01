/**
 * Request handling shared by the standalone MCP server on both SDK paths (1.x and, behind OMC_MCP_SDK=2, 2.x): the
 * tool list, the tool call, the python task policy and the capabilities. Each path only wires these into its server, so
 * the two stay byte-identical for the same tool list.
 */

import { resolve } from 'node:path';
import { withWriteOrigin } from '../lib/write-origin.js';
import { buildListToolsResponse, getEnabledTools, type ToolDef } from './tool-registry.js';

export const PYTHON_TOOL_NAME = 'python_repl';

export type StandaloneToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
};

/** The `tools/list` payload for the given tool list. */
export function listStandaloneTools(tools: ToolDef[]): { tools: ReturnType<typeof buildListToolsResponse>['tools'] } {
  return buildListToolsResponse(undefined, tools);
}

/** The `workingDirectory` argument of a call when it is a non-empty string; the directory the call writes from. */
function workingDirectoryOf(args: unknown): string | undefined {
  const workingDirectory = typeof args === 'object' && args !== null ? (args as { workingDirectory?: unknown }).workingDirectory : undefined;
  return typeof workingDirectory === 'string' && workingDirectory.length > 0 ? workingDirectory : undefined;
}

/** Runs one enabled tool. An unknown name, or a tool that throws, is an error result rather than a protocol error. */
export async function callStandaloneTool(
  tools: ToolDef[],
  name: string,
  args: unknown,
  options: { signal?: AbortSignal } = {},
): Promise<StandaloneToolResult> {
  const tool = getEnabledTools(undefined, tools).find((candidate) => candidate.name === name);
  if (!tool) {
    return {
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }

  try {
    // Only a task's call carries a signal, and only python_repl runs as a task. The LSP handlers take their output context
    // in the second position, so it is passed only with a signal: an empty options object would replace their default.
    const input = (args ?? {}) as unknown;
    const call = () => (options.signal ? tool.handler(input, options) : tool.handler(input));
    const workingDirectory = workingDirectoryOf(input);
    const result = await (workingDirectory === undefined ? call() : withWriteOrigin(resolve(workingDirectory), call));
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

/** Declared capabilities. `tools.listChanged` when the tool list can change while the server runs. */
export function standaloneCapabilities(options: { toolListChanged: boolean; resources: boolean }): {
  tools: { listChanged?: boolean };
  resources?: { listChanged?: boolean; subscribe?: boolean };
} {
  const tools = options.toolListChanged ? { listChanged: true } : {};
  return options.resources ? { tools, resources: {} } : { tools };
}
