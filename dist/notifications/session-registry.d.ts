/**
 * Session Registry Module
 *
 * Maps platform message IDs to tmux pane IDs for reply correlation.
 * Uses JSONL append format for atomic writes, following the pattern from
 * session-replay.ts with secure file permissions from daemon.ts.
 *
 * Registry location: XDG-aware global OMC state (legacy ~/.omc/state fallback for reads)
 * File permissions: 0600 (owner read/write only)
 */
export interface SessionMapping {
    platform: string;
    messageId: string;
    sessionId: string;
    tmuxPaneId: string;
    tmuxSessionName: string;
    event: string;
    createdAt: string;
    /** Chat thread the message started (Google Chat): a reply in that thread is a reply to the message. */
    threadId?: string;
    projectPath?: string;
    /** AskUserQuestion metadata used to target the Other/free-text field for mobile replies. */
    askUserQuestionOptionCount?: number;
    askUserQuestionAllowOther?: boolean;
    /** Approval-gate mapping: replies to this message resolve the gate instead of injecting a pane. */
    approvalRef?: {
        runsRoot: string;
        runId: string;
        activationId: string;
    };
}
/**
 * Reserve an empty registry while the exact listener generation is stopped.
 * Holding this lock prevents a concurrent notification registration from being
 * lost between its empty check and process termination.
 */
export declare function lockRegistryIfEmpty(): (() => void) | 'active' | null;
/**
 * Register a message mapping (atomic JSONL append).
 *
 * Uses O_WRONLY | O_APPEND | O_CREAT for atomic appends (up to PIPE_BUF bytes on Linux).
 * Each mapping serializes to well under 4096 bytes, making this operation atomic.
 */
export declare function registerMessage(mapping: SessionMapping): boolean;
/**
 * Load all mappings from the JSONL file
 */
export declare function loadAllMappings(): SessionMapping[];
/**
 * Look up a mapping by platform and message ID, or by thread ID: a chat reply in a thread names the thread.
 * Returns the most recent entry when duplicates exist (last match in append-ordered JSONL).
 */
export declare function lookupByMessageId(platform: string, messageId: string): SessionMapping | null;
/**
 * The most recent registry entry of a session: the pane a chat route with a session target injects into.
 */
export declare function lookupBySessionId(sessionId: string): SessionMapping | null;
/**
 * Remove all entries for a given session ID.
 * This is a rewrite operation (infrequent - only on session-end).
 */
export declare function removeSession(sessionId: string): boolean;
/**
 * Remove all entries for a given pane ID.
 * Called by reply listener when pane verification fails (stale pane cleanup).
 */
export declare function removeMessagesByPane(paneId: string): boolean;
/**
 * Remove entries older than MAX_AGE_MS (24 hours).
 * This is a rewrite operation (infrequent - called periodically by daemon).
 */
export declare function pruneStale(): boolean;
