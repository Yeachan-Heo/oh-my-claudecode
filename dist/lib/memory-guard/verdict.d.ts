/**
 * Write guard verdicts (OMC_MEMORY_GUARD=1).
 *
 * A verdict compares the text of a new memory write with the stored memory
 * candidates. It is lexical: no model is called, so paraphrases with no shared
 * words are not found. The rules follow the conflict rules of loom
 * (Apache-2.0, docs/features/memory/conflicts-and-refusal.md); the code is OMC's own.
 */
export type WriteKind = 'wiki' | 'note' | 'directive' | 'notepad';
/** clear: nothing similar; merge: same wiki title, the write appends; refines: the new text contains all of the old; duplicate: nothing new; conflict: same subject with a different value; rejected: blacklisted. */
export type WriteVerdict = 'clear' | 'duplicate' | 'merge' | 'refines' | 'conflict' | 'rejected';
export interface WriteInput {
    kind: WriteKind;
    title: string;
    text: string;
    tags: string[];
    category?: string | null;
    /** Aliases and sources of a wiki page: checked by the blacklist, not compared by the verdict. */
    aliases?: string[];
    sources?: string[];
}
/** A stored memory item the new write is compared with. `id` is the public id: wiki:<slug>, note:<timestamp>, directive:<timestamp>. */
export interface WriteCandidate {
    id: string;
    kind: WriteKind;
    title: string;
    text: string;
    tags: string[];
    category: string | null;
}
export interface WriteJudgement {
    verdict: WriteVerdict;
    /** Ids of the candidates behind the verdict; empty for clear. */
    with: string[];
}
/** Candidates compared with a write, at most this many, best overlap first. */
export declare const CANDIDATE_LIMIT = 5;
/** The distinct words of a text: letters, digits, underscores, dots, slashes and dashes, lowercased. Paths and versions stay whole. */
export declare function guardTokens(text: string): Set<string>;
/**
 * The candidates that may relate to a write: they share a tag or the category,
 * and at least one word with the write. A write with neither tags nor a category
 * (notepad) has no tag or category to share, so only the shared words count.
 * A directive is always a candidate: it carries no tags or category to share. Best overlap first, at most CANDIDATE_LIMIT.
 */
export declare function selectCandidates(input: WriteInput, candidates: WriteCandidate[]): WriteCandidate[];
/**
 * The verdict of a write against the candidates. The most serious verdict wins:
 * conflict, then duplicate, refines, merge, clear. Blank text is always clear.
 */
export declare function judgeWrite(input: WriteInput, candidates: WriteCandidate[]): WriteJudgement;
