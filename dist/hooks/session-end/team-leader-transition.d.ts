export declare const TEAM_TRANSITION_MAX_AGE_MS: number;
export interface TeamLeaderTransitionEnd {
    session_id: string;
    ended_at: string;
}
export interface TeamLeaderTransitionMarker {
    schema_version: 1;
    reason: 'clear' | 'resume';
    sessions: TeamLeaderTransitionEnd[];
    host_pid: number;
    host_started_at: string;
}
export declare function teamTransitionHostPid(): number;
/**
 * The directory that getOmcRoot() resolves the hand-over marker and the teams of a session from: the git worktree root (the same
 * root resolveToWorktreeRoot picks inside git), or the directory itself outside git. Outside git, getOmcRoot() does not put `.omc/`
 * into that directory: it uses the non-git state anchor (the workspace root when one exists, else the home directory), or the
 * centralized dir when OMC_STATE_DIR is set. The SessionEnd writer and the SessionStart reader both resolve through this function,
 * so they cannot disagree.
 */
export declare function teamTransitionRoot(directory: string): string;
export declare function teamTransitionMarkerPath(directory: string, hostPid: number): string;
/**
 * The marker at `markerPath` when it is readable and names this host and its start identity, without the ends older than the age
 * limit; null when it is unreadable, names another host, or has no end left. The SessionStart side hands the teams over from it,
 * and the SessionEnd side keeps its predecessors.
 */
export declare function readPendingTransitionMarker(markerPath: string, hostPid: number, hostStartedAt: string): TeamLeaderTransitionMarker | null;
/** SessionEnd side: a /clear or /resume records the ending session for its host. Other reasons write nothing. */
export declare function recordTeamLeaderTransition(directory: string, sessionId: string, reason: string): void;
/** The marker file's text, or null when there is no file. The SessionStart side waits on it to see whether an end is still writing. */
export declare function readTransitionMarkerText(markerPath: string): string | null;
/**
 * SessionStart side, after a complete hand-over: drops the handed-over sessions from the marker. A session that ended on this host
 * while the hand-over ran stays in it; the file is removed only when no session is left.
 */
export declare function releaseHandedOverPredecessors(markerPath: string, hostPid: number, hostStartedAt: string, handedOver: ReadonlySet<string>): void;
