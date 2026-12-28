/**
 * Finds the shared LSP daemon for this user, starts it when it is not running, and attaches to it.
 */
import type { OutputContext } from '../../grouped-file-output.js';
import { LspDaemonConnection } from './client.js';
import { type LspToolResult } from './protocol.js';
export interface LspDaemonPaths {
    /** Private directory that holds the socket and the pid file. */
    dir: string;
    /** The socket on POSIX. Windows listens on a named pipe whose name the pid file records, so this path is not used there. */
    socketPath: string;
    pidPath: string;
}
export interface LspDaemonStatus {
    reachable: boolean;
    pid: number | null;
    pidAlive: boolean;
}
export interface EnsureOptions {
    paths: LspDaemonPaths;
    /** The bundled daemon entry, bridge/lsp-daemon.cjs. */
    entryPath: string;
    /** Starts the daemon listening at endpoint. Defaults to a detached node process that runs entryPath. */
    spawnDaemon?: (endpoint: string) => void;
    /** Checks an existing socket before any attach to it. Defaults to assertSocketOwner. */
    checkSocketOwner?: (socketPath: string) => void;
    /**
     * Names the pipe of each daemon start. Set when the endpoint is a named pipe, so clients read the name from the pid file before
     * they attach. Defaults to newPipeName on Windows and to the socket path elsewhere.
     */
    nextPipeName?: () => string;
}
/**
 * Socket and pid paths for this user. The daemon directory and the file name carry the user, the protocol version and a hash of
 * the settings read by the LSP tools (OMC_LSP_*, OMC_DEVCONTAINER* and OMC_PYTHON_LSP) plus the executable-search environment,
 * with PATH resolved against the working directory. Users on one host do not share a daemon directory, and clients with
 * different settings or search paths use different daemons.
 */
export declare function resolveLspDaemonPaths(): LspDaemonPaths;
/** A named pipe for one daemon start. The random name keeps another local user from creating the pipe before the daemon does. */
export declare function newPipeName(): string;
/** Throws unless the socket belongs to the current uid. Only checked on POSIX systems. */
export declare function assertSocketOwner(socketPath: string, stat?: (target: string) => {
    uid: number;
}): void;
/**
 * Attaches to the running daemon, or starts one under a lock shared by all clients of this user.
 * Throws LspDaemonUnavailableError when the daemon cannot be reached or started. Every other failure on the way (a foreign
 * socket, a directory this user cannot use, a broken attach) is reported as LspDaemonUnavailableError too, so the caller falls
 * back to the local tools. The OMC_LSP_DAEMON switch is not read here: the caller checks it before it calls this.
 */
export declare function ensureLspDaemonConnection(options: EnsureOptions): Promise<LspDaemonConnection>;
/** Finds bridge/lsp-daemon.cjs next to the running bundle, or at the package root for src/ and dist/. */
export declare function resolveDaemonEntry(moduleDir?: string): string;
/**
 * The daemon connection of this process: one attached connection, re-established after the daemon closes it. `options` is read
 * at each connect; `now` is the clock of the failure memo.
 */
export declare class SharedLspDaemon {
    private readonly options;
    private readonly now;
    private sharedConnection;
    private connecting;
    private generation;
    private failure;
    private retryAt;
    constructor(options: () => EnsureOptions, now?: () => number);
    private connect;
    private open;
    /** Runs one LSP tool on the daemon. Throws LspDaemonUnavailableError when the daemon cannot be used. */
    call(tool: string, args: Record<string, unknown>, context: OutputContext, timeoutMs?: number): Promise<LspToolResult>;
    /** Detaches this process from the daemon. The daemon stops once its last lease is gone. */
    close(): Promise<void>;
}
/**
 * Runs one LSP tool on the shared daemon. Throws LspDaemonUnavailableError when OMC_LSP_DAEMON is not 1 or the daemon cannot be
 * used. timeoutMs bounds the call on this side; without it the client default applies.
 */
export declare function callLspDaemon(tool: string, args: Record<string, unknown>, context: OutputContext, timeoutMs?: number): Promise<LspToolResult>;
/** Detaches this process from the daemon. The daemon stops once its last lease is gone. */
export declare function closeLspDaemonConnection(): Promise<void>;
/**
 * Reports whether the daemon at these paths answers, and which pid it runs as. No caller in this PR: the bundled daemon's
 * --status command uses it, and that command arrives with the daemon wiring.
 */
export declare function readLspDaemonStatus(paths: LspDaemonPaths): Promise<LspDaemonStatus>;
