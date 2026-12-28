/** How long path B waits for the SessionStart marker of the session it started. */
export declare const SESSION_START_WAIT_MS = 30000;
export interface SessionLink {
    paneId: string;
    panePid: string;
    /** The tmux server socket the pane lives on. Null only for a state that names no server, which never links. */
    tmuxSocket: string | null;
    sessionId: string;
    transcriptPath: string | null;
}
export type LinkResult = {
    ok: true;
    link: SessionLink;
} | {
    ok: false;
    reason: string;
};
export type LinkCheck = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
/** The socket of the default tmux server of this user: tmux takes its directory from TMUX_TMPDIR, else from /tmp. */
export declare function defaultTmuxSocket(): string;
/** The tmux server of the calling process: the socket named in $TMUX, or the default server outside tmux. */
export declare function callerTmuxSocket(): string;
/** The pid of the process in the pane on the server `socket`, or null when tmux does not know the pane. */
export declare function panePid(paneId: string, socket?: string | null): string | null;
/**
 * When the program that holds the pane's terminal started (ms since epoch, to the second), or null when it cannot be told.
 * The program is the foreground process group of the pane's terminal. A start marker written before that start was left by
 * an earlier program in the same pane.
 */
export declare function paneProgramStartedAt(paneId: string, socket: string): number | null;
/**
 * The session whose start marker names the pane on the server `socket` (path A), with the pane pid read now. The
 * caller passes the socket of its own tmux server: a pane id alone does not name a pane, and when more than one session
 * names the pane the link is refused.
 */
export declare function findSessionForPane(omcRoot: string, paneId: string, socket: string, options?: {
    programStartedAt?: () => number | null;
}): LinkResult;
/** The session a pane currently belongs to on the server `socket`, from its start marker alone. Used by read-only observation. */
export declare function sessionMarkerForPane(omcRoot: string, paneId: string, socket: string, options?: {
    programStartedAt?: () => number | null;
}): {
    sessionId: string;
    tmuxSocket: string;
    transcriptPath: string | null;
} | null;
/**
 * Checks a saved link before a key is sent: the markers that name the pane on its server name the linked session only,
 * and unless `checkPid` is false, the pane pid is the saved one. With `checkPid` false tmux is not asked at all, neither for
 * the pid nor for the program start: a respawned pane gets a new pid, and a dead pane may not be reported by pid. With
 * `allowRemovedMarker` a pane whose marker is gone passes: SessionEnd removes the marker when claude exits normally. The
 * caller must then confirm the pane is dead before it restarts it.
 */
export declare function verifySessionLink(omcRoot: string, link: SessionLink, options?: {
    checkPid?: boolean;
    allowRemovedMarker?: boolean;
    programStartedAt?: () => number | null;
}): LinkCheck;
export interface StartSessionOptions {
    cwd: string;
    omcRoot: string;
    /** Output of `claude --help`; decides whether the session id is passed with --session-id. */
    claudeHelp?: () => string;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    pollMs?: number;
}
/**
 * Replaces the process of a dead pane with `claude --resume <session>`. The session id is checked first, because
 * it is typed into a shell. `respawn-pane -k` is only called for a pane the caller has confirmed dead.
 */
export declare function respawnPane(paneId: string, sessionId: string, socket?: string | null): void;
/**
 * Starts Claude in a new tmux pane on the caller's tmux server (path B) and waits for its SessionStart marker. With
 * `--session-id` the id is chosen here; without it the id is taken from the marker that appears for the new pane.
 */
export declare function startClaudeSession(options: StartSessionOptions): Promise<LinkResult>;
