import { Server } from '@modelcontextprotocol/sdk/server/index.js';
export declare function listToolsResponse(env?: NodeJS.ProcessEnv): {
    tools: import("../coordinator/tools.js").CoordinatorToolDefinition[];
};
export declare function callToolResponse(name: string, args: Record<string, unknown> | undefined, env?: NodeJS.ProcessEnv): Promise<{
    content: {
        type: "text";
        text: string;
    }[];
    isError: boolean;
}>;
export declare function createSessionCoordinatorServer(): Server;
export declare function runSessionCoordinatorServer(): Promise<void>;
/**
 * True when argv[1] names this module's file, also through a symlink: a stale plugin version directory is relinked to the
 * current one, so the path the client starts is not the path the module is loaded from.
 */
export declare function isEntryPoint(entryPath: string | undefined, moduleUrl: string): boolean;
