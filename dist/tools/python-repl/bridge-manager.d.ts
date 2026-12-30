/**
 * Bridge Manager - Python process lifecycle management
 *
 * Manages the gyoshu_bridge.py process:
 * - Spawning with proper environment detection
 * - Ensuring single bridge per session with security validations
 * - Graceful shutdown with signal escalation
 * - PID reuse detection via process identity verification
 */
import { BridgeMeta } from './types.js';
export interface EscalationResult {
    terminated: boolean;
    terminatedBy?: 'SIGINT' | 'SIGTERM' | 'SIGKILL';
    terminationTimeMs?: number;
}
export interface BridgeSessionCleanupResult {
    requestedSessions: number;
    foundSessions: number;
    terminatedSessions: number;
    errors: string[];
}
export interface BridgeEscalationOptions {
    gracePeriodMs?: number;
    sigtermGraceMs?: number;
    finalWaitMs?: number;
}
export interface BridgeSessionCleanupOptions extends BridgeEscalationOptions {
    parallel?: boolean;
}
export interface StaleBridgeCleanupResult {
    scannedSessions: number;
    staleSessions: number;
    activeSessions: number;
    filesRemoved: number;
    metaRemoved: number;
    socketRemoved: number;
    lockRemoved: number;
    errors: string[];
}
export declare function trackOwnedBridgeSession(sessionId: string): void;
/**
 * Verify that a bridge process is still running and is the same process
 * that was originally spawned (guards against PID reuse).
 *
 * Returns false if:
 * - Process is not alive
 * - Start time was recorded but doesn't match (PID reused)
 * - Start time was recorded but cannot be retrieved (fail-closed)
 */
export declare function verifyProcessIdentity(meta: BridgeMeta): Promise<boolean>;
/**
 * Build platform-specific spawn options for the Python bridge process.
 *
 * On Windows, `detached: true` can show a console window when a launcher
 * process (for example a venv `python.exe` or `cmd`) sits between Node and the
 * real interpreter, even with `windowsHide: true`. A non-detached child with
 * `windowsHide: true` stays hidden; the parent watchdog in the bridge shuts it
 * down if this process exits.
 */
export declare function getBridgeSpawnOptions(platform?: NodeJS.Platform): {
    detached: boolean;
    windowsHide: boolean;
};
/**
 * Spawn a new bridge server process for the given session.
 *
 * @param sessionId - Unique session identifier
 * @param projectDir - Optional project directory (defaults to cwd)
 * @returns BridgeMeta containing process information
 */
export declare function spawnBridgeServer(sessionId: string, projectDir?: string): Promise<BridgeMeta>;
/**
 * Get or spawn a bridge server for the session.
 *
 * Implements security validations:
 * - Anti-poisoning: Verifies sessionId in metadata matches expected
 * - Anti-hijack: Verifies socketPath is the expected canonical path
 * - Socket type: Verifies the socket path is actually a socket
 * - Process identity: Verifies PID + start time match
 *
 * @param sessionId - Unique session identifier
 * @param projectDir - Optional project directory (defaults to cwd)
 * @returns BridgeMeta for the active bridge
 */
export declare function ensureBridge(sessionId: string, projectDir?: string): Promise<BridgeMeta>;
/**
 * Return the metadata of a live bridge for the session, or null.
 *
 * Read-only counterpart of ensureBridge: it applies the same identity and
 * socket checks but never spawns a bridge and never deletes metadata.
 */
export declare function findLiveBridge(sessionId: string): Promise<BridgeMeta | null>;
/**
 * Terminate a bridge process with signal escalation.
 *
 * Escalation order:
 * 1. SIGINT - wait gracePeriodMs (default 5000ms)
 * 2. SIGTERM - wait 2500ms
 * 3. SIGKILL - immediate termination
 *
 * Uses process group kill (-pid) to also terminate child processes.
 *
 * @param sessionId - Session whose bridge to kill
 * @param options - Optional configuration
 * @returns EscalationResult with termination details
 */
export declare function killBridgeWithEscalation(sessionId: string, options?: BridgeEscalationOptions): Promise<EscalationResult>;
/**
 * Clean up bridge processes for explicit session IDs.
 * Used by session-end to terminate bridges created during the ending session.
 */
export declare function cleanupBridgeSessions(sessionIds: Iterable<string>, options?: BridgeSessionCleanupOptions): Promise<BridgeSessionCleanupResult>;
export declare function cleanupOwnedBridgeSessions(): Promise<BridgeSessionCleanupResult>;
/**
 * Clean up stale bridge artifacts across all runtime sessions.
 * "Stale" means metadata is invalid OR process is no longer alive.
 */
export declare function cleanupStaleBridges(): Promise<StaleBridgeCleanupResult>;
