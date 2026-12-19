/**
 * Retention of the saved subagent results (OMC_AGENT_RESULT=1, written by scripts/lib/agent-result-store.mjs).
 *
 * cleanupTransientState (index.ts) calls sweepAgentResults at each SessionEnd, in every session of the project: a result whose file is older
 * than the retention is removed, and the agent-results directory of a session once it is empty. The directory is judged by its entries only,
 * never followed when it is a link.
 */
/**
 * OMC_AGENT_RESULT_RETENTION_DAYS: days a saved result is kept, a whole number from 1 to 99999 (unset or empty: 14). Any other value gives 0,
 * which keeps every result.
 */
export declare function agentResultRetentionDays(env?: NodeJS.ProcessEnv): number;
/**
 * Removes the saved results under `sessionsDir` whose modification time is older than `days`, and the agent-results directory of each session
 * it leaves empty. Returns the number of files removed.
 */
export declare function sweepAgentResults(sessionsDir: string, days: number, now?: number): number;
