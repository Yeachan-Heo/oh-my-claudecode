export interface MergeConflictArgs {
    workerName: string;
    workerBranch: string;
    leaderBranch: string;
    conflictingFiles: string[];
    mergeBaseSha: string;
    observedAt: number;
}
export interface RebaseConflictArgs {
    workerName: string;
    workerBranch: string;
    leaderBranch: string;
    conflictingFiles: string[];
    baseSha: string;
    worktreePath: string;
    observedAt: number;
}
/**
 * Format a merge conflict notification destined for the leader inbox.
 * Pure: same input → same output.
 */
export declare function formatMergeConflictForLeader(args: MergeConflictArgs): string;
/**
 * Format a rebase conflict notification destined for a worker inbox.
 * Pure: same input → same output.
 */
export declare function formatRebaseConflictForWorker(args: RebaseConflictArgs): string;
