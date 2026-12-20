/**
 * Retention of the per-session state of subagents: the saved results (OMC_AGENT_RESULT=1, scripts/lib/agent-result-store.mjs), and the
 * structured yields, pending declarations and owned background jobs (OMC_AGENT_YIELD=1, OMC_BG_JOBS_GATE=1).
 *
 * cleanupTransientState (index.ts) calls sweepAgentResults at each SessionEnd, in every session of the project: a file whose modification time
 * is older than the retention is removed, and a directory of a session once it is empty. The directories are judged by their entries only,
 * never followed when they are links. removeEndingSessionAgentState removes the three new directories of the session that ends.
 */
/** Per-session directories of the subagent state written by the hooks (see scripts/lib/agent-yield.mjs and scripts/lib/owned-jobs.mjs). */
export declare const AGENT_YIELD_DIRS: readonly ["agent-yields", "agent-declarations", "owned-jobs"];
/**
 * OMC_AGENT_RESULT_RETENTION_DAYS: days a saved result is kept, a whole number from 1 to 99999 (unset or empty: 14). Any other value gives 0,
 * which keeps every result.
 */
export declare function agentResultRetentionDays(env?: NodeJS.ProcessEnv): number;
/**
 * Removes the files under the given per-session directories of `sessionsDir` whose modification time is older than `days`, and each of
 * those directories once it is empty. Returns the number of files removed.
 */
export declare function sweepAgentResults(sessionsDir: string, days: number, now?: number, dirNames?: readonly string[]): number;
/**
 * Removes the subagent state of the session that ends: its agent-yields, agent-declarations and owned-jobs directories. The session is over
 * when SessionEnd runs, so nothing of it is read again. Returns the number of directories removed.
 */
export declare function removeEndingSessionAgentState(sessionsDir: string, sessionId: string): number;
