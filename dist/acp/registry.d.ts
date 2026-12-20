export type SessionStatus = 'running' | 'idle' | 'closed';
export interface SessionRecord {
    id: string;
    label?: string;
    alias: string;
    /** Absolute project directory the run or session was started in. */
    cwd: string;
    mode: 'run' | 'session';
    status: SessionStatus;
    /** The agent's own session id, reused by session/load or session/resume. */
    agentSessionId?: string;
    /** The agent's protocol version and whether it supports session/load (v1 only). */
    protocolVersion?: number;
    loadSession?: boolean;
    /** Pid of the omc process that runs the turn, and of the adapter it started. */
    ownerPid?: number;
    adapterPid?: number;
    /** Start time of the adapter process (see process-identity.ts); the reap signals adapterPid only while it still matches. */
    adapterStartedAt?: string;
    createdAt: string;
    updatedAt: string;
    lastStopReason?: string;
}
/**
 * Claim of a session's turn: .omc/state/acp/<id>.claim, created exclusively (O_EXCL) and holding the owner's pid. Two turns of one session
 * cannot both hold it; a claim whose owner process is gone is stale and is taken over.
 */
export declare function claimSessionTurn(cwd: string, id: string): () => void;
/** A pid that is running, or that belongs to another user (EPERM). */
export declare function isPidAlive(pid: number): boolean;
/** Control socket of a running turn: .omc/state/acp/<id>.sock. */
export declare function socketPathFor(cwd: string, id: string): string;
/** Writes the record atomically: a concurrent reader (the heartbeat, another omc acp command) never sees a truncated file. */
export declare function saveSession(record: SessionRecord): void;
export declare function readSession(cwd: string, id: string): SessionRecord | undefined;
/** Every record of the project, the most recently updated first. */
export declare function listSessions(cwd: string): SessionRecord[];
/**
 * The record a target names: its id or label, or, without a target, the project's most recent record.
 * Anything else is an error, never a new session.
 */
export declare function resolveSessionTarget(cwd: string, target?: string): SessionRecord;
export declare function touch(record: SessionRecord): SessionRecord;
