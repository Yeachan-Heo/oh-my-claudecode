export interface SessionHistorySearchOptions {
  query: string;
  limit?: number;
  since?: string;
  sessionId?: string;
  project?: string;
  /** Confine discovery to the active Git worktree, without parent or legacy fallback. */
  workspaceOnly?: boolean;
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
  sourceType: 'project-transcript' | 'legacy-transcript' | 'omc-session-summary' | 'omc-session-replay';
  line: number;
  role?: string;
  entryType?: string;
  excerpt: string;
  /** The start of the entry's text, compacted and cut to 200 characters: where the entry begins, not only the excerpt. */
  head: string;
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
