/**
 * Trust tiers follow the completion-count idea from gastown (MIT): a worker gains
 * trust with each completed task. Only the idea is used here, not its code or text.
 */
export type TrustLevel = 'speculative' | 'tentative' | 'operational' | 'proven';
export interface TrackRecordEntry {
    completions: number;
    /** Informational only: trust tiers do not use it. */
    failures: number;
    /** Reserved for tasks returned to pending; nothing increments it yet, so it stays 0. */
    reopened: number;
    /** Summed elapsed milliseconds from task creation to a terminal status. */
    total_ms: number;
}
/** Keyed by `<worker_cli>:<role>`, for example `codex:executor`. */
export type TrackRecord = Record<string, TrackRecordEntry>;
export interface TrackRecordOutcome {
    kind: 'completed' | 'failed';
    durationMs: number;
}
export declare function trackRecordKey(workerCli: string, role: string): string;
/**
 * Role a worker is stored with, which keys its track record and profile: the role of its startup task,
 * else the configured role, else the agent type. Every site that reads or writes a worker's role uses this.
 */
export declare function workerRoleOf(assignedRole: string | null | undefined, configuredRole: string | undefined, agentType: string): string;
/** Tier from completions only: failures are recorded but do not lower trust. */
export declare function trustLevelFor(completions: number): TrustLevel;
export declare function trackRecordPath(cwd: string): string;
export declare function readTrackRecord(cwd: string): Promise<TrackRecord>;
/** Read-modify-write under a file lock, so concurrent completions never lose a count. */
export declare function recordTrackRecordOutcome(cwd: string, key: string, outcome: TrackRecordOutcome): Promise<void>;
