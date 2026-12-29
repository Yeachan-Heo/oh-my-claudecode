/**
 * Revision engine for desktop observation.
 *
 * Pure logic on top of the backend snapshots: for each observation it decides whether the caller gets the full tree,
 * a diff against the last tree of the same window, or no change. Element ids follow the native identity, which is the
 * application name and the index path from the desktop. The path is a position: an id names the element at that
 * position, and an element that moves to another position gets the id of that position. A token names one element at
 * one element revision; it goes stale when the element at its position is removed or changed after the token was
 * issued. A token is issued only for an element the caller can act on (an action, or focusable or editable).
 */
import { type NativeIdentity, type WindowSnapshot } from './types.js';
/** Why an observation returned the full tree instead of a diff. */
export declare const RESYNC_REASONS: readonly ["first_observation", "base_missing", "lineage_changed", "capture_incomplete", "diff_not_smaller", "replay_failed"];
export type ResyncReason = (typeof RESYNC_REASONS)[number];
/** The part of a node the caller sees and that the diff compares. */
export interface ViewNode {
    id: string;
    parent: string | null;
    role: string;
    name: string;
    /** Present and true only when the name was cut at the helper's per-node limit; the name is then a prefix. */
    nameTruncated?: boolean;
    /** Present only with nameTruncated: the digest of the whole name, which the comparison uses. */
    nameDigest?: string;
    text: string | null;
    /** Present and true only when the text was cut at the helper's per-node limit: the caller must not read it as the whole value. */
    textTruncated?: boolean;
    /** Present only with textTruncated: the digest of the whole text, which the comparison uses to see a change past the cut. */
    textDigest?: string;
    actions: string[];
    states: string[];
}
export interface ViewDiff {
    /** Ids of the whole tree in tree order after the change. */
    order: string[];
    /** Nodes that are new or whose content changed. */
    set: ViewNode[];
    /** Ids that were in the base and are gone. */
    remove: string[];
}
export interface ObservedNode extends ViewNode {
    /** Present only for nodes the caller may act on (an action, or focusable or editable), issued for the current element revision. */
    token?: string;
}
export type ObservationResult = {
    mode: 'full';
    revision: number;
    reason: ResyncReason;
    complete: boolean;
    nodes: ObservedNode[];
} | {
    mode: 'diff';
    revision: number;
    baseRevision: number;
    order: string[];
    set: ObservedNode[];
    remove: string[];
} | {
    mode: 'no_change';
    revision: number;
};
export interface ResolvedToken {
    window: string;
    id: string;
    identity: NativeIdentity;
    role: string;
    name: string;
    /** Digest of the whole name when the observation cut the name; the helper compares through it. */
    nameDigest?: string;
}
export interface RevisionEngineOptions {
    /** How many windows keep their last tree for diffs. The least recently observed one is dropped beyond this. */
    maxWindows?: number;
    /** Diff function. Tests replace it to check that a wrong diff is caught by the replay verification. */
    makeDiff?: (base: ViewNode[], next: ViewNode[]) => ViewDiff;
}
/**
 * The default diff: the new order, the nodes that are new or changed, and the ids that disappeared.
 */
export declare function makeDiff(base: ViewNode[], next: ViewNode[]): ViewDiff;
/**
 * Replays the diff on the base and checks that the result is the full new rendering. A diff that fails this
 * check must not reach the caller.
 */
export declare function verifyDiff(base: ViewNode[], next: ViewNode[], diff: ViewDiff): boolean;
export declare class DesktopRevisionEngine {
    private readonly maxWindows;
    private readonly makeDiffFn;
    /** Last tree per window query, least recently observed first. */
    private readonly windows;
    /** Windows whose tree was dropped, so the next observation says base_missing and not first_observation. */
    private readonly lost;
    /** Native identity to element id. Ids are issued in the order elements are first seen. */
    private readonly ids;
    private readonly tokens;
    /** Window query to element id to token. */
    private readonly tokensByWindow;
    constructor(options?: RevisionEngineOptions);
    /** Records one snapshot of a window and returns what the caller should receive. */
    observe(window: string, snapshot: WindowSnapshot): ObservationResult;
    /**
     * Resolves a token for an action. Throws element_stale when the token is unknown, its element is gone (removed, or no
     * longer at its position), or it changed after the token was issued.
     */
    resolveToken(token: string): ResolvedToken;
    private idOf;
    /** Keeps the revision of every element whose content is unchanged, and gives the others the new revision. */
    private assignRevisions;
    private changed;
    private resync;
    private store;
    /** Drops the last tree of a window and its tokens, so that the next observation starts over. */
    forget(window: string): void;
    /** Moves a stored window and its tokens from an old title to a new title of the same native window. */
    private rekeyWindow;
    /** Drops the tokens of the window whose element is not in `keep`. */
    private dropTokens;
    private observed;
    /** One token per element and element revision: an element that did not change keeps its token. */
    private issueToken;
}
