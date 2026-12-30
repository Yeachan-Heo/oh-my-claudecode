/**
 * True when merging the change `base..commit` again would put something back into the leader without a conflict.
 * A file the leader edited at the same lines conflicts in the real merge too, so it cannot come back unnoticed.
 */
export declare function leaderUndid(repoRoot: string, base: string, commit: string, leaderSha: string): boolean;
