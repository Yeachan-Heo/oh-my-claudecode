export interface SessionHistorySearchOptions {
    query: string;
    limit?: number;
    since?: string;
    sessionId?: string;
    /** Restrict matches to these session ids (used by `--pr`). */
    allowedSessionIds?: ReadonlySet<string>;
    project?: string;
    /** Confine discovery to the active Git worktree, without parent or legacy fallback. */
    workspaceOnly?: boolean;
    /** Also search transcripts in the session archive (omc session archive). */
    includeArchived?: boolean;
    caseSensitive?: boolean;
    contextChars?: number;
    workingDirectory?: string;
    /** Leave out the sessions that were switched off-record (the model-facing session_search sets it). */
    skipOffRecord?: boolean;
    /** Leave out this session id and the transcripts under its directory (its subagents). */
    excludeSessionId?: string;
    /** Masks a text before a match is taken from it, so an excerpt is cut from the masked text only. */
    maskText?: (text: string) => string;
}
export interface SessionHistoryMatch {
    sessionId: string;
    agentId?: string;
    timestamp?: string;
    projectPath?: string;
    sourcePath: string;
    sourceType: 'project-transcript' | 'legacy-transcript' | 'session-archive' | 'omc-session-summary' | 'omc-session-replay';
    line: number;
    role?: string;
    entryType?: string;
    excerpt: string;
}
export interface SessionHistorySearchReport {
    query: string;
    scope: {
        mode: 'current' | 'project' | 'all' | 'workspace';
        project?: string;
        workingDirectory?: string;
        since?: string;
        caseSensitive: boolean;
    };
    searchedFiles: number;
    totalMatches: number;
    results: SessionHistoryMatch[];
}
