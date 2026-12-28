export interface DiscoveredSession {
    path: string;
    sessionId: string;
    cwd: string;
    modified: string;
}
/** The Codex home: `CODEX_HOME`, else `~/.codex` (as the MCP registry resolves it). */
export declare function codexHomeDirectory(): string;
/** Codex rollouts under `<codexHome>/sessions` whose session cwd is `cwd`, newest first. */
export declare function discoverCodexSessions(cwd: string, codexHome?: string): DiscoveredSession[];
/**
 * Claude Code transcripts of the current directory's own project directory, newest first. The main repository and the
 * worktree parent of a worktree are other projects: their transcripts are not listed for it.
 */
export declare function discoverClaudeSessions(cwd: string): DiscoveredSession[];
