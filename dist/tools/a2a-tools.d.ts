import type { ToolDef } from '../mcp/tool-registry.js';
export declare const A2A_REPLY_MAX_CHARS = 8000;
export declare const A2A_TASK_MAX_BYTES = 4096;
interface ToolOptions {
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
    /** Where the agent registry (.omc/a2a-agents.json) is read from; the session's working directory by default. */
    cwd?: string;
}
/** The tool; the state dir and the environment are passed in by tests, and default to the OMC state and process.env. */
export declare function createA2aSendTool(options?: ToolOptions): ToolDef;
/** a2a_status: the task of a key, read from the peer; nothing is sent. */
export declare function createA2aStatusTool(options?: ToolOptions): ToolDef;
/** a2a_cancel: asks the peer to cancel the task of a key; it is reported canceled only after a read shows that state. */
export declare function createA2aCancelTool(options?: ToolOptions): ToolDef;
export declare const a2aTools: ToolDef[];
export {};
