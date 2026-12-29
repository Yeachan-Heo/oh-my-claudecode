/**
 * Wiki lifecycle operations (OMC_WIKI_HISTORY=1).
 *
 *   correct    a new page replaces one page, which becomes superseded
 *   withdraw   a page stops being served; nothing is removed
 *   supersede  one page replaces up to MAX_SUPERSEDED_PAGES pages
 *   merge      a duplicate page moves to archive/ and its links point to the survivor
 *   undo       reverts an earlier operation: the content kept in the history is written back as a new version
 *
 * Every operation runs under the wiki lock and writes through writePageUnsafe, so each
 * replaced version stays in the history. The receipt, .receipts/<requestId>.json, lists
 * the effects. A repeated request id returns that receipt and changes nothing; a correct that an interruption stopped
 * before its receipt is completed by the repeat.
 */
import { type WikiCategory } from './types.js';
/** Directory of request receipts under the wiki directory; claim writes share it. */
export declare const RECEIPTS_DIR = ".receipts";
/** Most pages one supersede operation may replace. */
export declare const MAX_SUPERSEDED_PAGES = 25;
/** The frontmatter fields that hold the lifecycle state of a page. */
export declare const STATE_KEYS: readonly ["lifecycle", "superseded_by", "supersedes", "valid_from", "valid_until", "lifecycle_at", "lifecycle_reason"];
/** The shape of a request id; a receipt is stored under it. */
export declare const REQUEST_ID_PATTERN: RegExp;
export type WikiLifecycleInput = {
    action: 'correct';
    page: string;
    title: string;
    content: string;
    tags?: string[];
    category?: WikiCategory;
    expectedRevision: number;
    requestId: string;
    reason: string;
} | {
    action: 'withdraw';
    page: string;
    expectedRevision: number;
    requestId: string;
    reason: string;
} | {
    action: 'supersede';
    page: string;
    replaces: string[];
    expectedRevision: number;
    requestId: string;
    reason: string;
} | {
    action: 'merge';
    page: string;
    other: string;
    expectedRevision?: number;
    requestId: string;
    reason: string;
} | {
    action: 'undo';
    target: string;
    requestId: string;
    reason: string;
};
/** The link fields of a claim: its subject, and the from and to of a relation claim. */
declare const CLAIM_LINK_FIELDS: readonly ["subject", "from", "to"];
type ClaimLinks = Partial<Record<(typeof CLAIM_LINK_FIELDS)[number], string>>;
/** What one operation did to the files. */
export type WikiLifecycleEffect = {
    kind: 'write';
    filename: string;
    revisionBefore: number;
    revisionAfter: number;
    sha256After: string;
} | {
    kind: 'create';
    filename: string;
    sha256After: string;
} | {
    kind: 'archive';
    filename: string;
    sha256: string;
    revision: number;
}
/**
 * filename is the merged page; survivor is the page the links name now; before holds the links the merge moved, with the page each named;
 * supersededBy holds the replacements the claim had before the merge, which an undo leaves as they are
 */
 | {
    kind: 'claim';
    filename: string;
    claimId: string;
    survivor: string;
    before: ClaimLinks;
    supersededBy: string[];
};
export interface WikiLifecycleReceipt {
    requestId: string;
    action: WikiLifecycleInput['action'];
    /** The request with file names, as it was applied; a repeat with the same id must match it */
    request: WikiLifecycleInput;
    recordedAt: string;
    effects: WikiLifecycleEffect[];
    /** For undo: the request id of the operation it reverted */
    target?: string;
    /** For an operation: the request id of the undo that reverted it */
    undoneBy?: string;
}
/** JSON with the keys of every object sorted: equal requests have equal text. */
export declare function canonical(value: unknown): string;
/**
 * Run one lifecycle operation under the wiki lock and return its receipt.
 * A request id used before returns the stored receipt when the request is the same.
 */
export declare function runWikiLifecycle(root: string, input: WikiLifecycleInput): WikiLifecycleReceipt;
export {};
