/**
 * Request handling shared by the standalone MCP server on both SDK paths (1.x and, behind OMC_MCP_SDK=2, 2.x): the
 * tool list, the tool call, the python task policy and the capabilities. Each path only wires these into its server, so
 * the two stay byte-identical for the same tool list.
 */
import { buildListToolsResponse, type ToolDef } from './tool-registry.js';
export declare const PYTHON_TOOL_NAME = "python_repl";
export type StandaloneToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError: boolean;
};
/** The `tools/list` payload for the given tool list. */
export declare function listStandaloneTools(tools: ToolDef[]): {
    tools: ReturnType<typeof buildListToolsResponse>['tools'];
};
/** Runs one enabled tool. An unknown name, or a tool that throws, is an error result rather than a protocol error. */
export declare function callStandaloneTool(tools: ToolDef[], name: string, args: unknown, options?: {
    signal?: AbortSignal;
}): Promise<StandaloneToolResult>;
/**
 * The task context for a call that runs as a task: a python `execute` with a session id. Other calls return undefined
 * and run as plain calls, as they do without the Tasks extension.
 */
export declare function pythonTaskContext(name: string, args: unknown): Record<string, unknown> | undefined;
/** Declared capabilities. `tools.listChanged` when the tool list can change while the server runs. */
export declare function standaloneCapabilities(options: {
    toolListChanged: boolean;
    resources: boolean;
}): {
    tools: {
        listChanged?: boolean;
    };
    resources?: {
        listChanged?: boolean;
        subscribe?: boolean;
    };
};
