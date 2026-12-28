/**
 * Client of one Debug Adapter Protocol (DAP) connection. Framing is the LSP one: a Content-Length header, a blank
 * line, then the JSON body (see src/tools/lsp/client.ts). Each request gets a seq and a timeout. Events go to
 * `onEvent` and to a queue, so an event that arrives before its waiter is not lost.
 *
 * Transports: stdio (the adapter's stdin and stdout), tcp (the adapter listens on a loopback port that replaces
 * ${port}), and socket (the adapter listens on a unix socket path that replaces ${socket}).
 */
import { type ChildProcess } from 'child_process';
import { type Socket } from 'net';
import type { Readable, Writable } from 'stream';
export declare const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
/** Placeholders in adapter args, built from parts so the literal does not read as a template. */
export declare const PORT_PLACEHOLDER: string;
export declare const SOCKET_PLACEHOLDER: string;
export type ConnectMode = 'stdio' | 'socket' | 'tcp';
export interface DapEvent {
    event: string;
    body: unknown;
}
/** A request or a wait that ran past its limit. Callers that treat a timeout as a result check for this class. */
export declare class DapTimeoutError extends Error {
    constructor(message: string);
}
export interface DapSpawnSpec {
    name: string;
    command: string;
    args: string[];
    cwd: string;
    connectMode: ConnectMode;
}
export interface DapClientOptions {
    onEvent?: (event: DapEvent) => void;
    /** Called once when the transport/child closes for good, so the owner can retire its state. */
    onClose?: () => void;
}
/** One live adapter connection. Create it with spawnDapClient. */
export declare class DapClient {
    readonly name: string;
    private readonly reader;
    private readonly writer;
    private readonly child;
    private readonly socketDir;
    private readonly onEvent;
    private readonly onClose;
    private buffer;
    private bufferStart;
    private bufferEnd;
    private nextSeq;
    private readonly pending;
    private readonly queue;
    private queuedBytes;
    private readonly waiters;
    private stderrTail;
    private closed;
    private closeReason;
    private readerEnded;
    private childClosed;
    private exitCode;
    private endTimer;
    private stoppingChild;
    private disposing;
    constructor(name: string, reader: Readable, writer: Writable, child: ChildProcess, socketDir: string | null, options: DapClientOptions, initialStderrTail?: string);
    get isClosed(): boolean;
    /** Send a request and resolve with its body. Rejects on an error response, on a timeout, or when the adapter ends. */
    request(command: string, args?: unknown, timeoutMs?: number): Promise<unknown>;
    /**
     * The next event named in `names`: a queued one if it already came, otherwise the first that arrives.
     * Rejects with DapTimeoutError when none comes within `timeoutMs`.
     */
    waitForEvent(names: readonly string[], timeoutMs: number): Promise<DapEvent>;
    /** Drop queued events with these names (used before an action whose result is the next such event). */
    discardEvents(names: readonly string[]): void;
    /**
     * Stop the adapter: the connection and the process. Safe to call more than once.
     * The promise resolves once the adapter process has exited.
     */
    dispose(): Promise<void>;
    private write;
    private handleData;
    /** Append a fragment with amortized growth, so a large frame arriving in small chunks is not recopied each time. */
    private appendToBuffer;
    private handleMessage;
    private deliver;
    private dropOldestEvent;
    private close;
    private stopChild;
    /** Ends the connection once the reader and the child are both done, or after EXIT_DRAIN_MS when they are not. */
    private endWhenDrained;
    private closeEnded;
    private stderrSuffix;
}
/** Start the adapter for `spec` and connect to it. */
export declare function spawnDapClient(spec: DapSpawnSpec, options?: DapClientOptions): Promise<DapClient>;
/**
 * How to start an adapter command. Windows cannot start a `.cmd` or `.bat` file without a shell, so those go through
 * cmd.exe with every value quoted for it; other commands start directly.
 */
export declare function adapterInvocation(command: string, args: readonly string[]): {
    command: string;
    args: string[];
    windowsVerbatimArguments: boolean;
};
/** Retry the connection until the adapter accepts it, the adapter exits, or `timeoutMs` passes. */
export declare function connectWithRetry(open: () => Socket, child: ChildProcess, name: string, timeoutMs?: number): Promise<Socket>;
