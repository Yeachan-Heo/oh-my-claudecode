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
    /** Control endpoint of the running session turn: a socket file on POSIX, a named pipe on Windows. Set while the turn runs, cleared when it ends. */
    controlEndpoint?: string;
    createdAt: string;
    updatedAt: string;
    lastStopReason?: string;
}
/**
 * Claim of a session's turn: .omc/state/acp/<id>.claim, holding the owner (JSON). The owner is written to a private file first and then
 * hard linked to the claim path, so the claim appears complete or not at all (a crash cannot leave an empty claim), and two turns of one
 * session cannot both hold it. A claim is taken over only when its owner is certainly gone (see isClaimStale).
 */
export declare function claimSessionTurn(cwd: string, id: string): () => void;
/** A pid that is running, or that belongs to another user (EPERM). */
export declare function isPidAlive(pid: number): boolean;
/**
 * Control endpoint of a session turn, chosen when the turn starts and saved in its record: .omc/state/acp/<id>.sock on POSIX. On Windows
 * it is a named pipe, which is not a file: its name carries random bytes drawn for this turn, so a pipe name is never reused and is never
 * computed again from the --cwd of a later command.
 */
export declare function newControlEndpoint(cwd: string, id: string): string;
/** A POSIX control socket is a file that can be checked and removed. A Windows named pipe is not on disk. */
export declare function socketIsFile(path: string): boolean;
/**
 * Removes the POSIX control socket of a turn that ended, if the record names the socket this project gives the record. A record can be
 * edited by hand and point at any path, so only a socket at that exact path is removed.
 */
export declare function removeControlSocket(cwd: string, record: SessionRecord): void;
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
