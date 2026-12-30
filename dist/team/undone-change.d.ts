/** What merging a change again does: nothing, alter something without a conflict, or only conflict. */
export type RemergeResult = 'same' | 'altered' | 'conflict';
/**
 * Merges the change `base..commit` into `ontoSha` again. `altered` means that something would come back without a
 * conflict; a file edited at the same lines conflicts in the real merge too, so it cannot come back unnoticed unless a
 * merge driver settles it.
 */
export declare function remerge(repoRoot: string, base: string, commit: string, ontoSha: string): RemergeResult;
/** Whether the change `base..tip` adds, in any file, a line that one of these commits added. */
export declare function addsLinesOf(repoRoot: string, commits: string[], base: string, tip: string): boolean;
/**
 * Whether the change `base..tip` adds, in any file, a block of neighbouring lines that this commit added. Unlike
 * addsLinesOf(), it does not take one common line for moved work. Each hunk of the commit is judged alone: three
 * neighbouring lines of it must match, or all of its lines if it has fewer. Such a short hunk does not count when all of
 * its lines were in the repository before the commit. Lines that the change adds far apart are not neighbours.
 */
export declare function movesLinesOf(repoRoot: string, commit: string, base: string, tip: string): boolean;
