import { DapClient, type DapEvent, type DapSpawnSpec } from './dap-client.js';
/** An idle session is closed after this long without a tool call. */
export declare const IDLE_TIMEOUT_MS: number;
export type SessionState = 'running' | 'stopped' | 'terminated';
export interface SourceBreakpoint {
    line: number;
    condition?: string;
}
export interface NamedBreakpoint {
    name: string;
    condition?: string;
}
export interface InstructionBreakpoint {
    instructionReference: string;
    condition?: string;
}
export interface DataBreakpoint {
    dataId: string;
    accessType: string;
    condition?: string;
}
/** The frame fields the tool needs after a stack_trace: the id, and the instruction pointer for disassemble. */
export interface FrameRef {
    id: number;
    instructionPointerReference?: string;
}
export declare class DebugSession {
    readonly id: string;
    readonly adapter: string;
    readonly cwd: string;
    readonly client: DapClient;
    state: SessionState;
    /** launched: the adapter started the program, so terminate ends it. attached: terminate leaves the process running. */
    mode: 'launched' | 'attached';
    capabilities: Record<string, unknown>;
    stoppedThreadId: number | undefined;
    stopReason: string | undefined;
    frames: FrameRef[];
    lastUsed: number;
    readonly sourceBreakpoints: Map<string, SourceBreakpoint[]>;
    functionBreakpoints: NamedBreakpoint[];
    instructionBreakpoints: InstructionBreakpoint[];
    dataBreakpoints: DataBreakpoint[];
    /** The access types each data id listed in data_breakpoint_info, checked by set_data_breakpoint. */
    readonly dataAccessTypes: Map<string, string[]>;
    private outputChunks;
    private outputStart;
    private outputHeadOffset;
    private outputBytes;
    private readonly stoppedThreads;
    private allThreadsStopped;
    private disposing;
    /** Ends the adapter when this process exits, so a server with no shutdown hook does not leave it running. */
    private readonly onExit;
    private constructor();
    /** Start the adapter. The session routes the adapter's events to itself from the first one. */
    static open(spec: DapSpawnSpec): Promise<DebugSession>;
    /** The client closed for good: no later stop or output can arrive, so do not keep reporting a live program. */
    private handleClientClosed;
    private clearStops;
    touch(): void;
    /** Whether the adapter can still take requests. */
    get isLive(): boolean;
    handleEvent(event: DapEvent): void;
    /** The program output kept so far (the newest MAX_OUTPUT_BYTES). */
    outputText(): string;
    /**
     * End the session: ask the adapter to disconnect, which ends a launched program and leaves an attached one running,
     * then stop the adapter. Safe to call more than once.
     */
    dispose(): Promise<void>;
    private disconnect;
    private appendOutput;
}
/** The session the tools act on, or null. */
export declare function currentSession(): DebugSession | null;
/** The live session, marked as used. Throws when there is none. */
export declare function requireSession(): DebugSession;
/**
 * Before a launch or an attach: refuses when a live session exists or another start is in flight, and forgets a dead one.
 * @throws Error when a live session is still open or a start is already in flight.
 */
export declare function assertNoLiveSession(): void;
/**
 * The right to start the one session. Identity decides ownership: only the reservation that beginSessionStart returned
 * can activate its session or release the slot, and a shutdown revokes it.
 */
export interface SessionStartReservation {
    readonly slot: 'debug-session';
}
/**
 * Reserve the one session slot across the asynchronous adapter startup. Pass the reservation to setActiveSession or releaseSessionStart.
 * @throws Error when a shutdown is in progress, or as assertNoLiveSession does.
 */
export declare function beginSessionStart(): SessionStartReservation;
/** Give back a reservation whose session will not become active. A reservation that is no longer held does nothing. */
export declare function releaseSessionStart(reservation: SessionStartReservation): void;
/**
 * Make `session` the current one, through the reservation its start began with, and start the idle check.
 * @throws Error when the reservation was released or revoked by a shutdown. `session` is closed then, so a late start cannot leak its adapter.
 */
export declare function setActiveSession(reservation: SessionStartReservation, session: DebugSession): void;
/** Close `session` and forget it if it is the current one. Safe to call more than once. */
export declare function endSession(session: DebugSession): Promise<void>;
/**
 * Close the current session and its adapter, and wait for every disposal that is still running.
 * standalone-server.ts calls it when the MCP server stops.
 */
export declare function shutdownDebugSessions(): Promise<void>;
