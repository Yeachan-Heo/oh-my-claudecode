/**
 * Snapshot-based team monitor — mirrors OMX monitorTeam semantics.
 *
 * Reads team config, tasks, worker heartbeats/status, computes deltas
 * against previous snapshot, emits events, delivers mailbox messages,
 * and persists the new snapshot for the next cycle.
 *
 * NO polling watchdog. The caller (runtime-v2 or runtime-cli) drives
 * the monitor loop.
 */
import type { TeamConfig, TeamInstanceBinding, TeamManifestV2, WorkerStatus, WorkerHeartbeat } from './types.js';
export declare function isValidPersistedMaxWorkers(value: unknown): value is number | undefined;
/** Accept only a complete revisioned authoritative config; return null for malformed values. */
export declare function validateRevisionedTeamConfig(value: unknown, expectedTeamName?: string): TeamConfig | null;
/** Legacy configs predate revision authority and require the complete historical core shape. */
export declare function validateLegacyTeamConfig(value: unknown, expectedTeamName?: string): TeamConfig | null;
export declare function readTeamConfig(teamName: string, cwd: string): Promise<TeamConfig | null>;
/** Recovery readers keep revisioned config authoritative without changing legacy reads. */
export declare function readRevisionedTeamConfig(teamName: string, cwd: string): Promise<{
    config: TeamConfig;
    stateRevision: number;
} | null>;
/** Reject a stale recovery writer before projecting config/manifest. `bound` is documented on SaveTeamConfigAtRevisionOptions. */
export declare function withTeamConfigMutationLock<T>(teamName: string, cwd: string, fn: () => Promise<T> | T, bound?: LockBound): Promise<T>;
/** Establish revision authority from a locked re-read of a legacy config. */
export declare function migrateTeamConfigRevision(teamName: string, cwd: string): Promise<{
    config: TeamConfig;
    stateRevision: number;
} | null>;
/** Fence families protected by the CAS ownership trust boundary. */
export type ActiveFenceFamily = 'active_scale_up' | 'active_scale_down' | 'active_recovery' | 'shutdown_attempt' | 'all_dead_recovery';
export type FenceReclaimAuthorization = Partial<Record<ActiveFenceFamily, true>>;
export interface SaveTeamConfigAtRevisionOptions {
    /**
     * Authorizes foreign-owner replacement for specific fence families after the
     * caller has verified reclaim eligibility (e.g. dead owner). Without this,
     * only same-owner phase transitions / revision rebases are permitted.
     */
    reclaim?: FenceReclaimAuthorization;
    /**
     * Authorizes clearing a fence. Release is never implied by numeric revision CAS alone.
     */
    release?: FenceReclaimAuthorization;
    /**
     * Authorizes the one leader_session_id change a /clear or /resume makes: from the ending session to its successor.
     */
    leaderSessionRebind?: {
        from: string;
    };
    /**
     * Bounds the config lock for a caller that must finish inside a hook budget: the wait for the lock and every process-start
     * read it makes. A read that does not answer in time is unknown; the lock is neither taken nor released, and the call throws.
     */
    lockBound?: LockBound;
}
export interface LockBound {
    waitMs: number;
    probeTimeoutMs: number;
}
/**
 * Trust boundary: a proposed config may only retain/replace active fences when
 * ownership identity matches the authoritative fence and the phase transition is
 * allowed, or when an explicit reclaim/release authorization is supplied.
 * Revision rebasing alone must never launder foreign ownership.
 */
export declare function assertActiveFenceOwnershipTransition(current: TeamConfig, proposed: TeamConfig, options?: SaveTeamConfigAtRevisionOptions): void;
export declare function saveTeamConfigAtRevision(config: TeamConfig, expectedRevision: number, cwd: string, afterCommit?: () => Promise<void> | void, options?: SaveTeamConfigAtRevisionOptions): Promise<boolean>;
export declare function rebindTeamLeaderSession(teamName: string, cwd: string, fromSessionId: string, toSessionId: string): Promise<boolean>;
export declare function readTeamManifest(teamName: string, cwd: string): Promise<TeamManifestV2 | null>;
export declare function readWorkerStatus(teamName: string, workerName: string, cwd: string): Promise<WorkerStatus>;
export declare function readWorkerHeartbeat(teamName: string, workerName: string, cwd: string): Promise<WorkerHeartbeat | null>;
export declare function writeShutdownRequest(teamName: string, workerName: string, fromWorker: string, cwd: string): Promise<void>;
export declare function readShutdownAck(teamName: string, workerName: string, cwd: string, requestedAfter?: string): Promise<{
    status: 'accept' | 'reject';
    reason?: string;
    updated_at?: string;
} | null>;
export declare function writeWorkerInbox(teamName: string, workerName: string, content: string, cwd: string): Promise<void>;
/**
 * Atomically replace the identity-bearing `starting` projection written by
 * startup with the first complete revisioned config.
 *
 * The caller MUST already hold `teamInstanceLifecycleLockPath(cwd, teamName)`
 * for the entire reservation/effects transaction. This function acquires only
 * the existing config-mutation lock and intentionally does not acquire the
 * lifecycle lock recursively.
 */
export declare function commitInitialTeamConfigUnderLock(config: TeamConfig, cwd: string, instance: TeamInstanceBinding): Promise<void>;
/**
 * Plain config writer for saves that keep active fences as they are or advance a
 * same-owner fence. It runs the fence ownership check with default options, so it
 * cannot clear, reclaim or replace a fence owned by another operation. Fence release
 * and reclaim go through saveTeamConfigAtRevision with explicit options.
 */
export declare function saveTeamConfig(config: TeamConfig, cwd: string, expectedRevision?: number): Promise<void>;
export declare function withScalingLock<T>(teamName: string, cwd: string, fn: () => Promise<T>, timeoutMs?: number): Promise<T>;
