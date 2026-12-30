/** What merging a change again does: nothing, alter something without a conflict, or only conflict. */
export type RemergeResult = 'same' | 'altered' | 'conflict';
/**
 * Merges the change `base..commit` into `ontoSha` again. `altered` means that something would come back without a
 * conflict; a file edited at the same lines conflicts in the real merge too, so it cannot come back unnoticed unless a
 * merge driver settles it.
 */
export declare function remerge(repoRoot: string, base: string, commit: string, ontoSha: string): RemergeResult;
/**
 * Whether the change `base..tip` adds a line, in any file, that one of these commits added. Finds work that was moved to
 * another file. A common line can match by chance, so this may only hold a worker.
 */
export declare function addsLinesOf(repoRoot: string, commits: string[], base: string, tip: string): boolean;
