/**
 * Shared types of the desktop tools: the snapshot a backend returns, the action it performs, and the
 * structured error codes the tools report back to the caller.
 */
/**
 * Native identity of an accessible object: the name of its application and its index path from the desktop. The path is
 * a position in the tree, not an object id: an element keeps its identity only while it stays at that position.
 */
export interface NativeIdentity {
    owner: string;
    path: string;
}
export interface SnapshotNode {
    identity: NativeIdentity;
    /** Identity of the parent node; null for a direct child of the window. */
    parent: NativeIdentity | null;
    role: string;
    /** The name, cut to the helper's per-node limit when it is longer. */
    name: string;
    /** True when the helper cut the name to its per-node limit. */
    nameTruncated?: boolean;
    /** Digest of the whole name, sent with a cut name so that a change past the cut is visible. */
    nameDigest?: string;
    text?: string;
    /** True when the helper cut the text to its per-node limit. */
    textTruncated?: boolean;
    /** Digest of the whole text, sent with a cut text so that a change past the cut is visible. */
    textDigest?: string;
    actions: string[];
    states: string[];
}
export interface WindowSnapshot {
    root: NativeIdentity;
    /** False when the walk stopped early (node limit reached, a child could not be read). */
    complete: boolean;
    /** Descendants of the window in depth-first order: a parent comes before its children. */
    nodes: SnapshotNode[];
}
export type DesktopAction = {
    kind: 'invoke';
} | {
    kind: 'focus';
} | {
    kind: 'set_text';
    text: string;
} | {
    kind: 'click';
} | {
    kind: 'key';
    keys: string;
};
export interface ActRequest {
    identity: NativeIdentity;
    role: string;
    name: string;
    action: DesktopAction;
    foreground: boolean;
    /** Digest of the whole name when the observation cut it: the helper compares the full name through it. */
    nameDigest?: string;
}
export interface DesktopBackend {
    /**
     * Finds the window by title and returns its tree, down to maxDepth levels when given (the window is level 1).
     * Throws DesktopError (target_ambiguous, backend_unavailable).
     */
    snapshot(window: string, maxDepth?: number): Promise<WindowSnapshot>;
    /** Performs one action on an element the caller has checked against the current revision. */
    act(request: ActRequest): Promise<void>;
}
export declare const DESKTOP_ERROR_CODES: readonly ["element_stale", "write_not_applied", "no_focused_text_input", "target_ambiguous", "backend_unavailable", "action_unknown"];
export type DesktopErrorCode = (typeof DESKTOP_ERROR_CODES)[number];
export declare class DesktopError extends Error {
    readonly code: DesktopErrorCode;
    constructor(code: DesktopErrorCode, message: string);
}
