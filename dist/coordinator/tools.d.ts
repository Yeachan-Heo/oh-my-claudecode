import { type CoordinatorResult } from './envelope.js';
/**
 * The tool surface of the session coordinator. Read tools are always listed; change tools are listed and run only
 * when OMC_COORDINATOR_MCP_MUTATIONS=1 (the adapter passes `mutations`). Every tool returns the result envelope.
 */
export interface CoordinatorToolOptions {
    env?: NodeJS.ProcessEnv;
    /** Whether change tools may run. Default: OMC_COORDINATOR_MCP_MUTATIONS=1 in the environment. */
    mutations?: boolean;
}
export interface CoordinatorToolDefinition {
    name: string;
    description: string;
    inputSchema: {
        type: 'object';
        properties: Record<string, unknown>;
        required?: string[];
    };
}
/** Short names of the tools whose effect changes state; they need OMC_COORDINATOR_MCP_MUTATIONS=1. */
export declare const CHANGE_TOOL_NAMES: readonly string[];
/** The tools to list. Change tools are listed only with mutations enabled. */
export declare function coordinatorToolDefinitions({ mutations }: {
    mutations: boolean;
}): CoordinatorToolDefinition[];
/** Runs one tool by its short name (list_sessions) or its listed name (omc_coordinator_list_sessions). Never throws. */
export declare function callCoordinatorTool(name: string, args?: Record<string, unknown>, options?: CoordinatorToolOptions): Promise<CoordinatorResult>;
