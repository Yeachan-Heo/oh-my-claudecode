/** Types of the pool helpers that TypeScript callers use (scripts/lib/jev-pool.mjs). */

export interface ClaudeAgentsRead {
  agents: unknown[];
}

export interface ClaudeAgentsError {
  error: string;
}

/** Read the rows of `claude agents --json` (or of the given argv). A failure is {error}, never rows. `timeoutMs` bounds the command (default 10 s). */
export function readClaudeAgents(options?: { argv?: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }): ClaudeAgentsRead | ClaudeAgentsError;

/** True when the process was started as `claude -p` or `claude --print`; an unreadable cmdline is false. */
export function isHeadlessClaude(pid: number, readCmdline?: (path: string, encoding: 'utf8') => string): boolean;

/** The number of main sessions from the counter command. */
export function countSessions(options?: { env?: NodeJS.ProcessEnv; readCmdline?: (path: string, encoding: 'utf8') => string }): { sessions: number } | { error: string };

/** The session pool is opt-in: only OMC_JEV_POOL=1 enables it. */
export function poolEnabled(env?: NodeJS.ProcessEnv): boolean;

/** The ceiling on main sessions (OMC_JEV_POOL_MAX_SESSIONS); 0 means no ceiling. */
export function sessionLimit(env?: NodeJS.ProcessEnv): number;

/** Removes the reservation of a launch that is over. Never throws. */
export function releaseSession(dir: string, file: string): void;
