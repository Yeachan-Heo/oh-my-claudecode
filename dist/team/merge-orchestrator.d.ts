export interface OrchestratorConfig {
    teamName: string;
    repoRoot: string;
    leaderBranch: string;
    cwd: string;
    /** Polling interval for both the commit watcher and rebase resolver. Defaults to 1000ms. */
    pollIntervalMs?: number;
    /** Bound on `drainAndStop`. Defaults to 10000ms. */
    drainTimeoutMs?: number;
    /** Persistent owner generation; stale attempts must not tear down its services. */
    serviceGeneration?: number;
    serviceAttemptId?: string;
}
export interface OrchestratorHandle {
    /** Reconcile live tips, with an optional base from a worktree created by this startup. */
    registerWorker(workerName: string, freshWorktreeBaseSha?: string): Promise<void>;
    /** Stop tracking a worker. Idempotent. */
    unregisterWorker(workerName: string): Promise<void>;
    /**
     * Stop polling and reconcile every worker's live branch. Bounded by drainTimeoutMs.
     */
    /** `handOff`: the work moves to another owner, so unmerged work is not reported as left at shutdown. */
    drainAndStop(options?: {
        handOff?: boolean;
    }): Promise<{
        unmerged: Array<{
            workerName: string;
            reason: string;
        }>;
    }>;
    /** Holds merges (polls) while the team state cannot be read. Registration and drain still run. */
    setPaused(paused: boolean): void;
    /** Run one poll cycle immediately (testing / debugging). */
    pollOnce(): Promise<void>;
    /** Inspect in-memory state (testing / debugging). */
    getState(): {
        workers: string[];
        lastShas: Record<string, string>;
        mergerWorktreePath: string;
    };
}
export type OrchestratorEventType = 'commit_observed' | 'merge_attempted' | 'merge_succeeded' | 'merge_conflict' | 'leader_blocked' | 'worker_withdrawn' | 'worker_base_rewritten' | 'rebase_triggered' | 'rebase_skipped_in_progress' | 'rebase_succeeded' | 'rebase_conflict' | 'rebase_start_failed' | 'rebase_resolved' | 'restart_recovery';
export declare function startMergeOrchestrator(config: OrchestratorConfig): Promise<OrchestratorHandle>;
export declare function recoverFromRestart(config: OrchestratorConfig): Promise<{
    orphanedRebases: string[];
    persistedShasLoaded: number;
}>;
