/**
 * Reads over claims (OMC_WIKI_CLAIMS=1): the view of one claim with the state of its evidence, the search modes of
 * wiki_claims, and the timeline on the claim dates (wiki_timeline). None of them write.
 */
export interface ClaimView {
    id: string;
    subject: string;
    claim_kind: string;
    lifecycle: string;
    revision: number;
    text: string;
    /** The state of each evidence id: ok, drift, missing or not-hashed */
    evidence: Array<{
        id: string;
        state: string;
    }>;
}
/** One claim with the state of its evidence. Null when the claim does not exist. */
export declare function claimView(root: string, id: string): ClaimView | null;
export type ClaimSearchMode = 'auto' | 'raw-claim' | 'source-evidence' | 'find-person' | 'route-question';
export interface ClaimHit {
    matchedClaimId: string;
    subject: string;
    text: string;
    evidenceSourceIds: string[];
}
export interface SubjectHit {
    subject: string;
    hits: number;
}
export interface ClaimSearchResult {
    mode: ClaimSearchMode;
    /** The matching active claims; empty for route-question */
    claims: ClaimHit[];
    /** route-question only: the subjects with matching claims, most hits first */
    subjects: SubjectHit[];
}
/**
 * Search the active claims.
 * - raw-claim: every query word is in the statement
 * - source-evidence: every query word is in the path, reference, quote or attribution of its evidence
 * - find-person: the query is in the attribution, and the subject page is tagged person
 * - route-question: like raw-claim, but only the subjects with their hit counts are returned
 * - auto: raw-claim or source-evidence
 */
export declare function searchClaims(root: string, query: string, mode: ClaimSearchMode): ClaimSearchResult;
export type TimelineField = 'occurred_at' | 'recorded_at' | 'updated_at' | 'due_at';
export interface TimelineOptions {
    field: TimelineField;
    /** Dates as YYYY-MM-DD, inclusive */
    from?: string;
    to?: string;
    /** day: one group per date; last_seen: one row per claim, in date order */
    mode: 'day' | 'last_seen';
    /** source: group the rows by the first evidence of the claim */
    groupBy?: 'source';
}
export interface TimelineRow {
    claimId: string;
    date: string;
    text: string;
}
export interface TimelineGroup {
    key: string;
    rows: TimelineRow[];
}
export interface TimelineResult {
    field: TimelineField;
    mode: TimelineOptions['mode'];
    groups: TimelineGroup[];
}
/**
 * The active claims whose date in `field` falls in the range. Each claim's date is the first ten characters of
 * its value, so the axis is calendar days. A claim with no value in the field is not on the timeline.
 */
export declare function claimTimeline(root: string, options: TimelineOptions): TimelineResult;
