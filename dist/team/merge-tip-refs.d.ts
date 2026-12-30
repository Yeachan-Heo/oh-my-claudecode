export declare function mergedTipRef(cwd: string, teamName: string, sha: string): string;
/** Withdrawn commits that a merge brought back into the leader's history without their change. Throws when Git cannot list them. */
export declare function loadWithdrawnCommits(cwd: string, teamName: string): string[];
/** Records withdrawn commits before the merge that contains them can land. Throws when Git refuses, so the merge must not land. */
export declare function pinWithdrawnCommits(cwd: string, teamName: string, shas: string[]): void;
/** Sanitized names of the workers recorded as held for withdrawn work. Throws when Git cannot list them. */
export declare function loadHeldWorkers(cwd: string, teamName: string): string[];
/** Records that a worker is held. Returns false when Git refuses the ref, so the caller can try again. */
export declare function pinHeldWorker(cwd: string, teamName: string, workerName: string, workerSha: string): boolean;
/** Best effort: a record that stays can only hold a worker that adds withdrawn lines again. */
export declare function unpinHeldWorker(cwd: string, teamName: string, workerName: string): void;
/**
 * Loads the recorded merged tips for a team and settles pending records left by
 * a crash or a failed merge.
 *
 * A ref whose target is its own tip is a settled record. A ref whose target is
 * different is pending: it was written before the leader could move, pointing
 * at the merge commit. If the leader contains the tip or the merge commit, or
 * the leader's reflog shows the merge commit once reached the branch, the record
 * is settled to the tip. Otherwise the merge never landed and the pending ref is
 * removed, so never-merged work is not held as undone. If a landed merge was
 * reset and the leader reflog expired before settlement, the evidence is gone
 * and the pending ref is treated as not landed.
 *
 * Throws when Git cannot list or inspect refs, so callers fail closed. A ref
 * whose object is missing drops only that record.
 */
export declare function loadMergedTips(cwd: string, teamName: string, leaderBranch: string): string[];
/**
 * Marks a worker tip as merged once the leader has received it, updating a
 * pending record to point at the worker tip. Returns false when Git refuses the
 * ref so the caller keeps the pending record and retries settlement at start.
 */
export declare function pinMergedTip(cwd: string, teamName: string, sha: string): boolean;
export type PendingMergedTipResult = 'pending' | 'settled' | 'failed';
/**
 * Records a pending merge before the leader branch can move: the ref is named by
 * the worker tip and points at the merge commit. A tip that is already settled
 * keeps its existing record. An existing pending record from an earlier attempt
 * is replaced with a compare-and-swap update only when Git evidence shows that
 * attempt never landed; a landed record is settled to the tip instead so it is
 * never overwritten or lost. Returns 'failed' when Git refuses the ref, in which
 * case the caller must not land the merge.
 */
export declare function pinPendingMergedTip(cwd: string, teamName: string, tip: string, mergeCommit: string, leaderBranch: string): PendingMergedTipResult;
export declare function unpinMergedTip(cwd: string, teamName: string, sha: string): void;
export type RemoveMergedTipRefsResult = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
/**
 * Remove every private merged-tip ref for a team once its auto-merge state is
 * removed for good. A non-Git or missing workspace has no records to remove.
 * Listing or deletion failures are reported so disposal can keep the team name
 * reserved and retry cleanup later.
 */
export declare function removeMergedTipRefs(cwd: string, teamName: string): RemoveMergedTipRefsResult;
