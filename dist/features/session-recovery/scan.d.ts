/**
 * Read-only scan for sessions a restart or a crash interrupted. A session is listed only with proof that it is not
 * running: its run ledger has a `start` edge with no `end` edge and its mode state for that run is still `active: true`, or its
 * turn was started and not ended (turn.json, written by the UserPromptSubmit and Stop hooks), and
 * its recover record names a claude host process (pid and start time) that is gone, or whose pid now belongs to another
 * process. A session without that proof is not listed: a live session is never reported as interrupted.
 *
 * The kind says what the transcript ends with. The scan never writes. The recovery records come from
 * scripts/lib/session-recover.mjs (written by the hooks).
 */
import { type ProcessInfo } from '../../../scripts/lib/session-recover.mjs';
export type RecoverKind = 'interrupted_turn' | 'interrupted_prompt' | 'degraded_history';
/** boot-changed: the machine restarted after the session was last started. host-exited: its host ended in the same boot. */
export type RecoverReason = 'boot-changed' | 'host-exited';
/** Looks up a process by pid: null when it does not exist. Throws when the process table cannot be read. */
export type ProcessLookup = (pid: number) => ProcessInfo | null;
export interface RecoverCandidate {
    sessionId: string;
    kind: RecoverKind;
    reason: RecoverReason;
    projectRoot: string;
    omcRoot: string;
    cwd: string;
    transcriptPath?: string;
    permissionMode: string | null;
    pluginRoot: string | null;
    configDir: string | null;
}
/** A session whose recorded host could not be read this time. It is neither listed as interrupted nor resumed. */
export interface UnknownSession {
    sessionId: string;
    projectRoot: string;
    cwd: string;
}
/** The interrupted sessions (resumable) and the sessions whose host state is unknown. */
export interface SessionScan {
    candidates: RecoverCandidate[];
    unknown: UnknownSession[];
}
export interface ScanOptions {
    globalRoot?: string;
    bootTime?: number;
    /** Process lookup for the host check; defaults to `ps` (Get-CimInstance on Windows). Tests inject it. */
    processInfo?: ProcessLookup;
}
/**
 * Interrupted sessions (a gone host) and unknown ones (a host that cannot be read this time). A host of another machine or pid
 * namespace is not judged, so it is neither. A session that is unknown in one place and gone in another is only a candidate.
 */
export declare function scanSessions(options?: ScanOptions): SessionScan;
export declare function scanRecoverableSessions(options?: ScanOptions): RecoverCandidate[];
