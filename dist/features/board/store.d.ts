/**
 * Board store: a task list under the omc state root, claimed and finished through the team task functions.
 *
 * Files live in `<omc root>/state/board/tasks/task-<id>.json`. The team functions run unchanged; the board supplies its own
 * storage, claim lock and callbacks. Expired or failed attempts go back to pending, and the third one blocks the task.
 */
import type { TeamTaskStatus } from '../../team/contracts.js';
import type { RenewTaskClaimResult, ReleaseTaskClaimResult, TeamTaskV2, TransitionTaskResult } from '../../team/types.js';
export interface BoardOptions {
    leaseMs?: number;
}
/** Proof of a claim: the worker that holds the task and the token claim returned. */
export interface BoardLease {
    worker: string;
    token: string;
}
export interface AddTaskInput {
    subject: string;
    description: string;
    depends_on?: string[];
    /** Verify command kept for later; the board stores it in metadata.verify and never runs it. */
    verify?: string;
}
export type BoardClaimResult = {
    ok: true;
    task: TeamTaskV2;
    claimToken: string;
} | {
    ok: false;
    error: 'task_not_found' | 'claim_conflict' | 'blocked_dependency' | 'not_pending';
    /** With not_pending: the status that refused the claim. */
    status?: TeamTaskStatus;
    /** With blocked_dependency: the unfinished dependencies. */
    dependencies?: string[];
};
export type BoardRetryResult = {
    ok: true;
    task: TeamTaskV2;
} | {
    ok: false;
    error: 'task_not_found' | 'not_blocked' | 'claim_conflict';
    /** With not_blocked: the status that refused the retry. */
    status?: TeamTaskStatus;
};
export interface Board {
    addTask(input: AddTaskInput): Promise<TeamTaskV2>;
    getTask(taskId: string): Promise<TeamTaskV2 | null>;
    claim(taskId: string, worker: string): Promise<BoardClaimResult>;
    done(taskId: string, lease: BoardLease, result?: string): Promise<TransitionTaskResult>;
    fail(taskId: string, lease: BoardLease, reason: string): Promise<TransitionTaskResult>;
    renew(taskId: string, lease: BoardLease): Promise<RenewTaskClaimResult>;
    release(taskId: string, lease: BoardLease): Promise<ReleaseTaskClaimResult>;
    /** Puts a blocked task back to pending with its attempts and error cleared. Any other status is refused. */
    retry(taskId: string): Promise<BoardRetryResult>;
}
/** Opens the board for `cwd`. Refuses a board whose files git tracks. */
export declare function openBoard(cwd: string, options?: BoardOptions): Board;
