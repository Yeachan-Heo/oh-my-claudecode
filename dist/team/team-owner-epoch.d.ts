import { readFileSync } from 'fs';
import { execFileSync } from 'node:child_process';
import type { TeamRuntimeOwnerEpoch } from './types.js';
export interface OwnerFence {
    epoch: number;
    nonce: string;
}
export interface OwnerEpochRecord extends TeamRuntimeOwnerEpoch {
    schema_version: 1;
    heartbeat?: {
        observed_at: string;
        detail?: string;
    };
    payload_hash: string;
}
export interface OwnerEpochInput {
    pid?: number;
    processStartedAt?: string;
    nonce?: string;
    heartbeat?: OwnerEpochRecord['heartbeat'];
}
export type OwnerFenceCheck = {
    ok: true;
    record: OwnerEpochRecord;
} | {
    ok: false;
    reason: 'missing' | 'malformed' | 'superseded' | 'mismatch';
};
/**
 * `timeoutMs` bounds every exec-based probe (PowerShell, sysctl, ps) when a caller passes it; without it each probe runs
 * unbounded. The Linux /proc read is a synchronous file read and is not bounded.
 */
export declare function processStartIdentityForPlatform(pid: number, platform?: NodeJS.Platform, exec?: typeof execFileSync, timeoutMs?: number): string | null;
export declare function isValidProcessStartIdentity(value: unknown, platform?: NodeJS.Platform): value is string;
/**
 * Return a process creation token suitable for destructive resource
 * ownership.  Unlike `processStartIdentityForPlatform`, this never uses the
 * Darwin second-resolution `ps` fallback and includes Linux boot identity so
 * PID/start-tick reuse after reboot cannot match.
 */
export declare function strictProcessStartIdentityForPlatform(pid: number, platform?: NodeJS.Platform, exec?: typeof execFileSync, read?: typeof readFileSync): string | null;
export declare function isValidStrictProcessStartIdentity(value: unknown, platform?: NodeJS.Platform): value is string;
/** Hook callers and the hand-over lock pass `PROCESS_START_PROBE_TIMEOUT_MS`; other callers leave the probe unbounded. */
export declare const PROCESS_START_PROBE_TIMEOUT_MS = 1000;
export declare function currentProcessStartIdentity(pid?: number, timeoutMs?: number): string | null;
export declare function currentStrictProcessStartIdentity(pid?: number): string | null;
export type ProcessIdentityObservation = 'matching' | 'dead' | 'unknown';
/**
 * Observe one strict process incarnation.  `unknown` is deliberately
 * distinct from `dead`: an unavailable or coarse probe never authorizes
 * destructive cleanup.
 */
export declare function observeProcessIdentity(record: Pick<TeamRuntimeOwnerEpoch, 'pid' | 'process_started_at'>): ProcessIdentityObservation;
export declare function isProcessIdentityDead(record: Pick<OwnerEpochRecord, 'pid' | 'process_started_at'>, timeoutMs?: number): boolean;
export declare function readLatestOwnerEpoch(cwd: string, teamName: string): OwnerEpochRecord | null;
/** Publish a complete, canonical epoch through a hard link. Epoch files are never reclaimed. */
export declare function publishOwnerEpoch(cwd: string, teamName: string, epoch: number, input?: OwnerEpochInput): OwnerEpochRecord;
export declare function requireOwnerProcessIdentity(record: OwnerEpochRecord, pid?: number, processStartedAt?: string | null): OwnerEpochRecord;
export declare function checkOwnerFence(cwd: string, teamName: string, fence: OwnerFence): OwnerFenceCheck;
export declare function requireOwnerFence(cwd: string, teamName: string, fence: OwnerFence): OwnerEpochRecord;
