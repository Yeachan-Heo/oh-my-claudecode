/**
 * Preference tuner: for each active user directive, looks for a later user message that corrects it and proposes the
 * correction as a provisional text with the words it rests on. The start context shows the proposal as provisional only while
 * the tuner is on. The directive text changes only when the user confirms it (`omc tune confirm <id>`); `omc tune reject <id>`
 * drops it.
 */
export declare const REVIEW_PAGE = 10;
export interface PreferenceTuneReport {
    calls: number;
    lines: string[];
}
export declare function parseCorrection(text: string): {
    correction: string;
    evidence: string;
} | null;
/**
 * Proposes corrections for the active directives that have a later correcting message. One call per batch of MAX_STATEMENTS
 * messages: the batches of a directive follow each other within the run, within the daily limit.
 */
export declare function tunePreferences({ directory, now }: {
    directory: string;
    now?: number;
}): Promise<PreferenceTuneReport>;
export interface ReviewPage {
    lines: string[];
    /** The cursor of the next page, or null on the last page. */
    next: number | null;
}
/**
 * The corrections that wait for review, a page of REVIEW_PAGE from `cursor`.
 */
export declare function reviewCorrections({ directory, cursor }: {
    directory: string;
    cursor?: number;
}): Promise<ReviewPage>;
/** The proposal becomes the directive text. */
export declare function confirmCorrection({ directory, id }: {
    directory: string;
    id: string;
}): Promise<void>;
/** The proposal is dropped; the directive keeps its text, and the tuner does not propose the same text again. */
export declare function rejectCorrection({ directory, id }: {
    directory: string;
    id: string;
}): Promise<void>;
