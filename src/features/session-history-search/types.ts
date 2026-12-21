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
