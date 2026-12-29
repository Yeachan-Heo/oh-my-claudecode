export interface GhProcessOptions {
    timeoutMs: number;
    maxBufferBytes: number;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    killGraceMs?: number;
}
/** Kill every active gh process group, for the MCP server's shutdown path. */
export declare function terminateActiveGhProcesses(): void;
/** Number of tracked gh child processes; used by regressions to assert cleanup. */
export declare function activeGhProcessCount(): number;
export declare function runGhProcess(args: string[], options: GhProcessOptions): Promise<string>;
