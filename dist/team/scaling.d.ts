/**
 * Dynamic worker scaling for team mode — Phase 1: Manual Scaling.
 *
 * Provides scale_up (add workers mid-session) and scale_down (drain + remove idle workers).
 * Gated behind the OMC_TEAM_SCALING_ENABLED environment variable.
 *
 * Key design decisions:
 * - Monotonic worker index counter (next_worker_index in config) ensures unique names
 * - File-based scaling lock prevents concurrent scale operations
 * - 'draining' worker status for graceful transitions during scale_down
 */
import type { CanonicalTeamRole } from "../shared/types.js";
import { type WorkerInfo } from "./team-ops.js";
import { type TeamConfig } from "./types.js";
export declare function isScalingEnabled(env?: NodeJS.ProcessEnv): boolean;
export interface ScaleUpResult {
    ok: true;
    addedWorkers: WorkerInfo[];
    newWorkerCount: number;
    nextWorkerIndex: number;
    servicesSync: "synced" | "repair_required";
}
export interface ScaleDownResult {
    ok: true;
    removedWorkers: string[];
    newWorkerCount: number;
}
export interface ScaleError {
    ok: false;
    error: string;
}
/**
 * The explicit role every owned task of the worker names (task.role), normalized as the start path reads it; undefined unless they all name the same role. A role that the task
 * text routed is never returned, so a scale-up worker gets no OMC_TEAM_ROLE from it.
 */
export declare function explicitWorkerRole(tasks: readonly {
    role?: string;
}[]): CanonicalTeamRole | undefined;
/**
 * Returns true if the active_scale_up fence blocks team mutations.
 * A 'committed' fence proves workers were durably persisted and the
 * release write failed; it may be safely reclaimed (cleared) by a
 * later operation with exact operation identity verification.
 * Historical 'effects' without commit proof always blocks — it
 * represents ambiguous partial state that requires explicit repair.
 */
export declare function scaleUpFenceBlocks(config: TeamConfig): boolean;
/**
 * Add workers to a running team mid-session.
 *
 * Acquires the file-based scaling lock, reads the current config,
 * validates capacity, creates new tmux panes, and bootstraps workers.
 */
export declare function scaleUpOwned(teamName: string, count: number, agentType: string, tasks: Array<{
    subject: string;
    description: string;
    owner?: string;
    blocked_by?: string[];
    role?: string;
}>, cwd: string, env?: NodeJS.ProcessEnv): Promise<ScaleUpResult | ScaleError>;
export interface ScaleDownOptions {
    /** Worker names to remove. If empty, removes idle workers up to `count`. */
    workerNames?: string[];
    /** Number of idle workers to remove (used when workerNames is not specified). */
    count?: number;
    /** Force kill without waiting for drain. Default: false. */
    force?: boolean;
    /** Drain timeout in milliseconds. Default: 30000. */
    drainTimeoutMs?: number;
}
/**
 * Remove workers from a running team.
 *
 * Sets targeted workers to 'draining' status, waits for them to finish
 * current work (or force kills), then removes tmux panes and updates config.
 */
export declare function scaleDownOwned(teamName: string, cwd: string, options?: ScaleDownOptions, env?: NodeJS.ProcessEnv): Promise<ScaleDownResult | ScaleError>;
/**
 * Public scale facade; the owned algorithm applies the recovery exclusion under its existing lock.
 *
 * @deprecated No replacement; removal in the next major.
 */
export declare function scaleUp(teamName: string, count: number, agentType: string, tasks: Array<{
    subject: string;
    description: string;
    owner?: string;
    blocked_by?: string[];
    role?: string;
}>, cwd: string, env?: NodeJS.ProcessEnv): Promise<ScaleUpResult | ScaleError>;
/**
 * Public scale-down facade; force and drain behavior are delegated unchanged.
 *
 * @deprecated No replacement; removal in the next major.
 */
export declare function scaleDown(teamName: string, cwd: string, options?: ScaleDownOptions, env?: NodeJS.ProcessEnv): Promise<ScaleDownResult | ScaleError>;
export declare function resolveWorkerReadyTimeoutMs(env: NodeJS.ProcessEnv): number;
