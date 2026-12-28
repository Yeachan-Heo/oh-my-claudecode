/** One row of `claude agents --json` as the host wrote it; the fields below are the documented ones. */
export interface HostAgent {
    id?: string;
    sessionId?: string;
    name?: string;
    state?: string;
    status?: string;
    waitingFor?: unknown;
    cwd?: string;
    [field: string]: unknown;
}
/**
 * Reads the host's session list through the shared reader (scripts/lib/jev-pool.mjs), so the coordinator and the
 * session pool read `claude agents --json` the same way. The starter is the claude command (OMC_JEV_SESSION_STARTER, else `claude`).
 */
export declare function readHostAgents(starter: string, env?: NodeJS.ProcessEnv): HostAgent[];
