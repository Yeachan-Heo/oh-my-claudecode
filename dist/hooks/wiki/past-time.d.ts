/**
 * Reads at an earlier record time or world time (OMC_WIKI_HISTORY=1).
 *
 * The record clock picks the version: the newest one recorded at or before knownAsOf.
 * The world clock then checks that version's valid_until and valid_from against asOf.
 * A revision number reads that stored version directly.
 */
import type { WikiPage } from './types.js';
export type WikiVerdict = 'value' | 'no_recorded_assertion' | 'withdrawn' | 'ended' | 'not_retained';
export type WikiGapReason = 'before_retained_history' | 'retention_window';
/** The time arguments of a read. */
export interface WikiTimeOptions {
    /** Record time: the version recorded at or before this instant, the newest one */
    knownAsOf?: string;
    /** World time: the answered version must hold at this instant */
    asOf?: string;
    /** A stored revision by its number; not combined with the two times */
    revision?: number;
}
export interface WikiCoverage {
    known_as_of: string;
    complete: boolean;
    gaps: Array<{
        reason: WikiGapReason;
    }>;
    /** Record time of the oldest version that can be answered, or null when there is none */
    retained_from: string | null;
    summary: string;
}
export interface WikiPastRead {
    verdict: WikiVerdict;
    /** Revision of the version the answer is about, or null when no version answers */
    revision: number | null;
    /** The page as it stood in the answered version; set only for verdict value */
    page: WikiPage | null;
    coverage: WikiCoverage;
}
/** One entry of a page's history, as wiki_history lists it. */
export interface WikiVersionInfo {
    revision: number;
    recordedAt: string;
    /** When the next write replaced this version; null for the current one */
    supersededAt: string | null;
    current: boolean;
    /** Operation of the write that replaced this version */
    op: string | null;
    requestId: string | null;
    sha256: string | null;
    /** Revisions folded out of the history, for a range entry */
    folded: {
        from: number;
        to: number;
    } | null;
}
/** True for an ISO date or date-time, the only time text the time arguments take. */
export declare function isTimeText(value: string): boolean;
/** Every history entry of a page, oldest first, for wiki_history. Empty when the page is unknown. */
export declare function listPageVersions(root: string, filename: string): WikiVersionInfo[];
/**
 * Answer a read of one page. Returns null when the page is not in the wiki and has no history.
 * Only the value verdict carries the page; the others say why no text is returned.
 */
export declare function readPastPage(root: string, filename: string, options: WikiTimeOptions, keepWithdrawn?: boolean): WikiPastRead | null;
/**
 * Every page name in the wiki or with history, sorted. A page archived or withdrawn still counts. A name with path parts
 * has no history directory, so it is skipped: one such file must not fail a read of every page.
 */
export declare function allPageFilenames(root: string): string[];
/** The pages that answer a value verdict at the given times; with includeInactive, withdrawn ones too. */
export declare function pagesAt(root: string, options: WikiTimeOptions, includeInactive?: boolean): WikiPage[];
/** The pages whose text at these times the history no longer keeps: a search or a list cannot read them. */
export declare function notRetainedAt(root: string, options: WikiTimeOptions): string[];
/** The stored versions of a page, newest first, as wiki_history and `omc memory history` print them. */
export declare function formatPageHistory(filename: string, versions: WikiVersionInfo[]): string;
