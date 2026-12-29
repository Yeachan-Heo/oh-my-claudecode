import type { TeamTaskStatus } from '../contracts.js';
import type { TeamTask, TeamTaskV2, TaskReadiness, ClaimTaskResult, TransitionTaskResult, ReleaseTaskClaimResult, RenewTaskClaimResult, TaskRecoveryAdoptionProof, TaskRecoveryAdoptionResult, TaskRecoveryCheckpoint, TaskRecoveryReleaseResult, TaskRecoveryRequeueResult, TaskRecoveryRequeueSidecar } from '../types.js';
interface TaskReadDeps {
    readTask: (teamName: string, taskId: string, cwd: string) => Promise<TeamTask | null>;
}
/** Lease window granted by claim, renewal, and recovery adoption. */
export declare const TASK_CLAIM_LEASE_MS: number;
/**
 * Lease window for claim, renewal, and recovery adoption. OMC_TEAM_TASK_LEASE_MS
 * overrides the default; values that are not a positive number fall back to
 * TASK_CLAIM_LEASE_MS, and larger values are capped at 4 h.
 */
export declare function taskLeaseMs(): number;
export interface TaskDependencyFields {
    id?: unknown;
    depends_on?: unknown;
    blocked_by?: unknown;
}
/**
 * `depends_on` is the canonical dependency field, while `blocked_by` is kept
 * for compatibility with older task producers. Once both fields are present
 * they must describe the same ordered set; otherwise a reader could claim a
 * task using one field while a monitor or writer reasons about the other.
 */
export declare function validateTaskDependencies(fields: TaskDependencyFields, errorMessage?: string): string[];
/**
 * Build the canonical persisted representation for a newly-created task.
 *
 * Task files are the source of truth, so every producer must use the same
 * dependency normalization and must not persist null/undefined optional
 * fields that readers treat as absent.
 */
export declare function createTaskRecord(id: string, task: Omit<TeamTask, 'id' | 'created_at'>): TeamTaskV2;
export declare function computeTaskReadiness(teamName: string, taskId: string, cwd: string, deps: TaskReadDeps): Promise<TaskReadiness>;
interface ClaimTaskDeps extends TaskReadDeps {
    teamName: string;
    cwd: string;
    readTeamConfig: (teamName: string, cwd: string) => Promise<{
        workers: Array<{
            name: string;
        }>;
        active_recovery?: {
            recovery_id: string;
            worker_name: string;
        };
    } | null>;
    withTaskClaimLock: <T>(teamName: string, taskId: string, cwd: string, fn: () => Promise<T>) => Promise<{
        ok: true;
        value: T;
    } | {
        ok: false;
    }>;
    normalizeTask: (task: TeamTask) => TeamTaskV2;
    isTerminalTaskStatus: (status: TeamTaskStatus) => boolean;
    taskFilePath: (teamName: string, taskId: string, cwd: string) => string;
    writeAtomic: (path: string, data: string) => Promise<void>;
    launchAttemptId?: string;
    taskBaseline?: (workerName: string) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
    /** Runs under the claim lock before the claim is written; a returned reason withdraws the claim (stack_base_unavailable). */
    prepareWorktree?: (task: TeamTaskV2) => string | undefined;
    isClaimFenced?: () => Promise<boolean>;
    /** Re-checked under the claim lock on the locked task read; false refuses the claim. */
    claimGate?: (task: TeamTaskV2) => Promise<boolean>;
    /** Lease window for claim and renewal; defaults to taskLeaseMs(). */
    leaseMs?: number;
}
export declare function claimTask(taskId: string, workerName: string, expectedVersion: number | null, deps: ClaimTaskDeps): Promise<ClaimTaskResult>;
export declare function requiresDelegationComplianceEvidence(task: Pick<TeamTaskV2, 'delegation'>): boolean;
interface TransitionDeps extends ClaimTaskDeps {
    canTransitionTaskStatus: (from: TeamTaskStatus, to: TeamTaskStatus) => boolean;
    appendTeamEvent: (teamName: string, event: {
        type: 'task_completed' | 'task_failed';
        worker: string;
        task_id?: string;
        message_id?: string | null;
        reason?: string;
    }, cwd: string) => Promise<unknown>;
    markTaskCompleted: (teamName: string, taskId: string, cwd: string) => Promise<void>;
    /** Records a terminal outcome for the task owner; failures are logged, never block the transition. */
    recordOutcome: (outcome: {
        owner: string;
        outcome: 'completed' | 'failed';
        durationMs: number;
    }) => Promise<void>;
    /** Metadata a completion records: the owner's worktree HEAD, which a stacked dependent starts from. */
    completionMetadata?: (ownerName: string) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
}
export declare function transitionTaskStatus(taskId: string, from: TeamTaskStatus, to: TeamTaskStatus, claimToken: string, terminalData: {
    result?: string;
    error?: string;
    metadata?: Record<string, unknown>;
} | undefined, deps: TransitionDeps): Promise<TransitionTaskResult>;
type ReleaseDeps = ClaimTaskDeps;
export declare function releaseTaskClaim(taskId: string, claimToken: string, workerName: string, deps: ReleaseDeps): Promise<ReleaseTaskClaimResult>;
type RenewTaskClaimDeps = ClaimTaskDeps;
/**
 * Extends the lease of a live claim so a worker on a long-running task can
 * still complete, release, or checkpoint it after the original 15-minute
 * window. Fencing is preserved: an expired lease is never renewed (dead-worker
 * recovery owns it), the claim token and owner must match, and a task with a
 * recovery reservation or adoption is never renewed.
 */
export declare function renewTaskClaim(taskId: string, claimToken: string, workerName: string, deps: RenewTaskClaimDeps): Promise<RenewTaskClaimResult>;
export declare function listTasks(teamName: string, cwd: string, deps: {
    teamDir: (teamName: string, cwd: string) => string;
    isTeamTask: (value: unknown) => value is TeamTask;
    normalizeTask: (task: TeamTask) => TeamTaskV2;
    stateError?: (path: string, cause: 'json' | 'schema' | 'unreadable') => Error;
}): Promise<TeamTask[]>;
export interface RecoveryTaskTransitionDeps extends ClaimTaskDeps {
    readRecoverySidecar: (teamName: string, recoveryId: string, taskId: string, cwd: string) => Promise<TaskRecoveryRequeueSidecar | null | 'malformed'>;
    writeRecoverySidecar: (teamName: string, recoveryId: string, taskId: string, sidecar: TaskRecoveryRequeueSidecar, cwd: string) => Promise<void>;
    selectRecoveryCheckpoint: (teamName: string, task: TeamTaskV2, cwd: string) => Promise<{
        ok: true;
        checkpoint: TaskRecoveryCheckpoint;
        path: string;
    } | {
        ok: false;
        error: 'missing' | 'malformed' | 'stale' | 'ambiguous';
    }>;
    readRecoveryCheckpoint: (path: string) => Promise<{
        ok: true;
        checkpoint: TaskRecoveryCheckpoint;
        path: string;
    } | {
        ok: false;
        error: 'missing' | 'malformed' | 'stale' | 'ambiguous';
    }>;
    verifyAdoptionToken: (token: string, hash: string) => boolean;
}
export interface RequeueRecoveredTaskInput {
    recoveryId: string;
    requestId: string;
    taskId: string;
    replacementWorker: string;
    replacementGeneration: number;
    adoptionTokenHash: string;
}
export declare function requeueRecoveredTask(input: RequeueRecoveredTaskInput, deps: RecoveryTaskTransitionDeps): Promise<TaskRecoveryRequeueResult>;
/**
 * Returns a task this recovery reserved or adopted to the queue: pending, unowned, and no longer reserved or adopted, so
 * claims can take it again. A task without a reservation or adoption is already released and replays as ok; a reservation
 * or adoption of another recovery is not released.
 */
export declare function releaseRecoveryReservation(taskId: string, recoveryId: string, deps: RecoveryTaskTransitionDeps, workerName?: string): Promise<TaskRecoveryReleaseResult>;
export declare function adoptRecoveryReservations(taskIds: string[], workerName: string, proof: TaskRecoveryAdoptionProof, deps: RecoveryTaskTransitionDeps): Promise<TaskRecoveryAdoptionResult[]>;
export {};
