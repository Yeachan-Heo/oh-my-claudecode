/**
 * Merges a sandbox branch, or a linked worktree of this repository, into the main working tree.
 *
 * The change is the source's difference from its base: the snapshot a sandbox branch was forked from, or the merge base
 * of the source's HEAD and the main HEAD for any other worktree. It is read from plumbing output as bytes, so no textconv,
 * prefix setting or text encoding alters it, and it is applied with `git apply --3way`. Every refusal runs before the main
 * tree is written: a merge, rebase or cherry-pick in progress, unmerged entries, unsaved or untracked files that overlap the
 * change, a symbolic link above a changed path, ignored files the source tracks, a path that is not valid UTF-8, and a binary
 * conflict. The merged result is left unstaged.
 */
export type MergeOutcome = 'nothing' | 'merged' | 'conflict';
/** What a merge is about to do: shown before the first write and kept in the undo record. */
export interface MergePlan {
    readonly source: string;
    /** Every path the change touches. */
    readonly files: readonly string[];
    readonly snapshot_id: string;
    /** Shell commands that put the main tree back to its state before the merge, run in order. */
    readonly undo: readonly string[];
}
export interface MergeResult {
    readonly outcome: MergeOutcome;
    /** The source worktree, which is kept whatever the outcome. */
    readonly source: string;
    /** Every path the change touches. */
    readonly files: readonly string[];
    /** Paths left with conflict markers in the main tree; empty unless the outcome is `conflict`. */
    readonly conflicts: readonly string[];
    /** The snapshot of the main tree taken before the merge; absent when nothing was merged. */
    readonly snapshot_id?: string;
    readonly undo: readonly string[];
}
/**
 * Merges `source` (a sandbox branch id, or a path to a worktree of the repository `cwd` belongs to) into the main working
 * tree. `beforeWrite` receives the plan (files, snapshot, undo commands) before the first write. Every refusal happens
 * before any write. A conflict leaves the markers in the main tree and returns the conflicted paths. A second merge that
 * starts while one runs is refused; a lock left by a killed merge is taken over by the file lock.
 */
export declare function mergeIntoMainTree(cwd: string, source: string, beforeWrite?: (plan: MergePlan) => void): MergeResult;
