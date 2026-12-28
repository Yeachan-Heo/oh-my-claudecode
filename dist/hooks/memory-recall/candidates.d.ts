/**
 * What the recall hook may inject without a judge. An approved item is a wiki page with `recall: true` and a
 * `recall_summary`, a claim with a `recall_summary`, a project directive or a project note. Conflicted items,
 * withdrawn or superseded pages, and anything past its valid_until or expiry, are left out. A keyword hit on the raw
 * wiki text is never an approval: it is a pointer, or, for a page with `recall: true`, a candidate for the judge or the
 * reranker (see recall.ts).
 *
 * Trust: a project directive or note is taken as stored in the project memory. The directive detector writes each
 * explicit pattern hit of a user message as a directive, so a one-off instruction can be recalled later. A page or
 * claim counts as approved by its `recall` flag and `recall_summary` alone; whoever can write those fields decides
 * what is recalled. Changing this needs an owner decision, it is not a default change.
 */
export interface Candidate {
    /** Public id: wiki:<slug>, claim:<id>, directive:<timestamp> or note:<timestamp>. */
    id: string;
    title: string;
    /** The approved text that may be injected. */
    text: string;
    sha256: string;
}
export declare function sha256Of(text: string): string;
/** Every approved item of the project as it is now. A missing project memory file yields no directives or notes. */
export declare function loadApprovedCandidates(root: string, now: number): Promise<Candidate[]>;
/** Distinct words of at least 3 letters or digits, lowercase, without stop words. */
export declare function wordsOf(text: string): Set<string>;
/** How many words of the query appear in the candidate's title or text. */
export declare function overlapScore(query: Set<string>, candidate: Candidate): number;
