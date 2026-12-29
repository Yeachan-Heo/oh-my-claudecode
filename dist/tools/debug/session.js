/**
 * The debug session of the debug tool. One live session at a time. The session keeps what the tool reads back from
 * DAP events (the last stop, the program output, the breakpoints it has sent) and closes the adapter when it is
 * terminated, after 10 minutes without a tool call, or in shutdownDebugSessions.
 */
import { randomBytes } from 'crypto';
import { spawnDapClient } from './dap-client.js';
/** An idle session is closed after this long without a tool call. */
export const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 1000;
/** How long a session waits for the adapter to answer disconnect before it stops the adapter anyway. */
const DISCONNECT_TIMEOUT_MS = 2_000;
/** The program output kept for the output action; older bytes are dropped first. */
const MAX_OUTPUT_BYTES = 128 * 1024;
export class DebugSession {
    id;
    adapter;
    cwd;
    client;
    state = 'running';
    /** launched: the adapter started the program, so terminate ends it. attached: terminate leaves the process running. */
    mode = 'launched';
    capabilities = {};
    stoppedThreadId;
    stopReason;
    frames = [];
    lastUsed = Date.now();
    sourceBreakpoints = new Map();
    functionBreakpoints = [];
    instructionBreakpoints = [];
    dataBreakpoints = [];
    /** The access types each data id listed in data_breakpoint_info, checked by set_data_breakpoint. */
    dataAccessTypes = new Map();
    outputChunks = [];
    outputStart = 0;
    outputHeadOffset = 0;
    outputBytes = 0;
    stoppedThreads = new Map();
    allThreadsStopped = false;
    disposing = null;
    /** Ends the adapter when this process exits, so a server with no shutdown hook does not leave it running. */
    onExit = () => {
        this.client.dispose();
    };
    constructor(adapter, cwd, client) {
        this.id = randomBytes(4).toString('hex');
        this.adapter = adapter;
        this.cwd = cwd;
        this.client = client;
    }
    /** Start the adapter. The session routes the adapter's events to itself from the first one. */
    static async open(spec) {
        let session = null;
        const client = await spawnDapClient(spec, {
            onEvent: (event) => session?.handleEvent(event),
            onClose: () => session?.handleClientClosed(),
        });
        session = new DebugSession(spec.name, spec.cwd, client);
        // Defensive: a client closed before this await resumed had no session for onClose to reach. A spawn failure never gets here; spawnDapClient rejects it.
        if (client.isClosed)
            session.handleClientClosed();
        process.once('exit', session.onExit);
        return session;
    }
    /** The client closed for good: no later stop or output can arrive, so do not keep reporting a live program. */
    handleClientClosed() {
        this.state = 'terminated';
        this.clearStops();
    }
    clearStops() {
        this.stoppedThreads.clear();
        this.allThreadsStopped = false;
        this.stoppedThreadId = undefined;
        this.stopReason = undefined;
    }
    touch() {
        this.lastUsed = Date.now();
    }
    /** Whether the adapter can still take requests. */
    get isLive() {
        return this.state !== 'terminated' && !this.client.isClosed;
    }
    handleEvent(event) {
        const body = (event.body ?? {});
        switch (event.event) {
            case 'stopped': {
                const reason = typeof body.reason === 'string' ? body.reason : 'unknown';
                const threadId = typeof body.threadId === 'number' ? body.threadId : undefined;
                if (threadId === undefined)
                    this.stoppedThreads.clear();
                else
                    this.stoppedThreads.set(threadId, reason);
                this.allThreadsStopped = body.allThreadsStopped === true;
                this.state = 'stopped';
                this.stoppedThreadId = threadId;
                this.stopReason = reason;
                this.frames = [];
                return;
            }
            case 'continued': {
                // DAP says an omitted allThreadsContinued means true; only an explicit false is per-thread.
                const allThreads = body.allThreadsContinued !== false;
                const threadId = typeof body.threadId === 'number' ? body.threadId : undefined;
                if (allThreads) {
                    this.clearStops();
                    this.frames = [];
                    this.state = 'running';
                    return;
                }
                if (threadId === undefined)
                    return;
                this.stoppedThreads.delete(threadId);
                if (this.stoppedThreads.size === 0) {
                    if (this.allThreadsStopped) {
                        // Other threads are still stopped, but the adapter has not named one; do not claim the session is running.
                        this.stoppedThreadId = undefined;
                        this.stopReason = undefined;
                    }
                    else {
                        this.clearStops();
                        this.state = 'running';
                    }
                    this.frames = [];
                }
                else if (this.stoppedThreadId === threadId) {
                    // Fall back to the most recent remaining stop, so a different stopped thread stays visible.
                    const [lastId, lastReason] = [...this.stoppedThreads.entries()].at(-1);
                    this.stoppedThreadId = lastId;
                    this.stopReason = lastReason;
                    this.frames = [];
                }
                return;
            }
            case 'terminated':
                this.state = 'terminated';
                this.clearStops();
                // The adapter can stay up until it is disconnected; dispose is idempotent and keeps the captured output.
                retireSession(this);
                return;
            case 'exited':
                // The process ended, not the DAP session: output and a terminated event can still follow, so keep the client
                // open until terminated (or the idle check or shutdown) closes it.
                this.state = 'terminated';
                this.clearStops();
                return;
            case 'output':
                if (typeof body.output === 'string')
                    this.appendOutput(body.output);
                return;
            default:
                return;
        }
    }
    /** The program output kept so far (the newest MAX_OUTPUT_BYTES). */
    outputText() {
        const parts = [];
        if (this.outputStart < this.outputChunks.length) {
            parts.push(this.outputChunks[this.outputStart].subarray(this.outputHeadOffset));
            for (let i = this.outputStart + 1; i < this.outputChunks.length; i++)
                parts.push(this.outputChunks[i]);
        }
        return Buffer.concat(parts).toString('utf8');
    }
    /**
     * End the session: ask the adapter to disconnect, which ends a launched program and leaves an attached one running,
     * then stop the adapter. Safe to call more than once.
     */
    dispose() {
        this.disposing ??= this.disconnect();
        return this.disposing;
    }
    async disconnect() {
        this.state = 'terminated';
        process.off('exit', this.onExit);
        if (!this.client.isClosed) {
            const terminateDebuggee = this.mode === 'launched';
            await this.client
                .request('disconnect', { terminateDebuggee }, DISCONNECT_TIMEOUT_MS)
                .catch(() => undefined);
        }
        await this.client.dispose();
    }
    appendOutput(text) {
        // An empty chunk would add an array entry that contributes no bytes, so the cap below would never prune it.
        if (text.length === 0)
            return;
        let bytes = Buffer.from(text, 'utf8');
        if (bytes.length > MAX_OUTPUT_BYTES) {
            // Keep only the bounded tail of an oversized event, so the discarded prefix is not pinned. Older output is
            // dropped entirely: after a character-boundary cut the tail is a contiguous suffix, and older chunks are not.
            let cut = bytes.length - MAX_OUTPUT_BYTES;
            while (cut < bytes.length && (bytes[cut] & 0xc0) === 0x80)
                cut++;
            bytes = Buffer.from(bytes.subarray(cut));
            this.outputChunks = [bytes];
            this.outputStart = 0;
            this.outputHeadOffset = 0;
            this.outputBytes = bytes.length;
            return;
        }
        this.outputChunks.push(bytes);
        this.outputBytes += bytes.length;
        while (this.outputBytes > MAX_OUTPUT_BYTES) {
            const excess = this.outputBytes - MAX_OUTPUT_BYTES;
            const oldest = this.outputChunks[this.outputStart];
            const available = oldest.length - this.outputHeadOffset;
            if (available <= excess) {
                // Advance the head instead of shifting the array, so evicting one chunk is O(1) for tiny output events.
                this.outputBytes -= available;
                this.outputChunks[this.outputStart] = Buffer.alloc(0);
                this.outputStart++;
                this.outputHeadOffset = 0;
                continue;
            }
            // Move the head forward, and stop on a character boundary so a multi-byte character is never split.
            let cut = this.outputHeadOffset + excess;
            while (cut < oldest.length && (oldest[cut] & 0xc0) === 0x80)
                cut++;
            this.outputBytes -= cut - this.outputHeadOffset;
            this.outputHeadOffset = cut;
        }
        if (this.outputStart > 1_024 && this.outputStart * 2 > this.outputChunks.length) {
            this.outputChunks = this.outputChunks.slice(this.outputStart);
            this.outputStart = 0;
        }
    }
}
let active = null;
let cleanupTimer = null;
/** The startup reservation from beginSessionStart, until setActiveSession takes it, releaseSessionStart returns it, or a shutdown revokes it. */
let pendingStart = null;
let shuttingDown = false;
/** Disposals that were started without an await, such as the idle check's, so shutdown can wait for them too. */
const disposals = new Set();
/** Start a disposal whose result nobody awaits; the tracked promise never rejects, so it cannot go unhandled. */
function retireSession(session) {
    const settled = session.dispose().catch(() => undefined);
    const tracked = settled.finally(() => {
        disposals.delete(tracked);
    });
    disposals.add(tracked);
}
/** Await a disposal and record it. The returned promise rejects like dispose(), for callers that await cleanup. */
function disposeSession(session) {
    const disposal = session.dispose();
    const tracked = disposal.catch(() => undefined).finally(() => {
        disposals.delete(tracked);
    });
    disposals.add(tracked);
    return disposal;
}
function clearCleanupTimer() {
    if (!cleanupTimer)
        return;
    clearInterval(cleanupTimer);
    cleanupTimer = null;
}
/** The session the tools act on, or null. */
export function currentSession() {
    return active;
}
/** The live session, marked as used. Throws when there is none. */
export function requireSession() {
    if (!active)
        throw new Error('No active debug session. Launch or attach first.');
    active.touch();
    return active;
}
/**
 * Before a launch or an attach: refuses when a live session exists or another start is in flight, and forgets a dead one.
 * @throws Error when a live session is still open or a start is already in flight.
 */
export function assertNoLiveSession() {
    if (pendingStart)
        throw new Error('A debug session is already starting. Wait for it to finish before launching another.');
    if (!active)
        return;
    if (active.isLive) {
        throw new Error(`Debug session ${active.id} is still active. Terminate it before launching another.`);
    }
    retireSession(active);
    active = null;
    clearCleanupTimer();
}
/**
 * Reserve the one session slot across the asynchronous adapter startup. Pass the reservation to setActiveSession or releaseSessionStart.
 * @throws Error when a shutdown is in progress, or as assertNoLiveSession does.
 */
export function beginSessionStart() {
    if (shuttingDown)
        throw new Error('Debug sessions are shutting down. Launch is refused.');
    assertNoLiveSession();
    const reservation = { slot: 'debug-session' };
    pendingStart = reservation;
    return reservation;
}
/** Give back a reservation whose session will not become active. A reservation that is no longer held does nothing. */
export function releaseSessionStart(reservation) {
    if (pendingStart === reservation)
        pendingStart = null;
}
/**
 * Make `session` the current one, through the reservation its start began with, and start the idle check.
 * @throws Error when the reservation was released or revoked by a shutdown. `session` is closed then, so a late start cannot leak its adapter.
 */
export function setActiveSession(reservation, session) {
    if (pendingStart !== reservation) {
        retireSession(session);
        throw new Error('The debug session start is no longer reserved, so the session is closed. It was released or a shutdown revoked it.');
    }
    // beginSessionStart saw no live session, and only the held reservation can set `active`, so `active` is null here.
    pendingStart = null;
    active = session;
    if (!cleanupTimer) {
        cleanupTimer = setInterval(() => {
            if (active && Date.now() - active.lastUsed > IDLE_TIMEOUT_MS) {
                void endSession(active).catch(() => undefined);
            }
        }, CLEANUP_INTERVAL_MS);
        cleanupTimer.unref();
    }
}
/** Close `session` and forget it if it is the current one. Safe to call more than once. */
export async function endSession(session) {
    if (active === session) {
        active = null;
        clearCleanupTimer();
    }
    await disposeSession(session);
}
/**
 * Close the current session and its adapter, and wait for every disposal that is still running.
 * standalone-server.ts calls it when the MCP server stops.
 */
export async function shutdownDebugSessions() {
    shuttingDown = true;
    // Revoked, not awaited: a start that is still opening may take as long as its adapter, and the session it opens is closed in setActiveSession.
    pendingStart = null;
    try {
        for (;;) {
            if (active)
                await endSession(active);
            if (disposals.size > 0) {
                await Promise.all(disposals);
                continue;
            }
            if (!active)
                return;
        }
    }
    finally {
        shuttingDown = false;
        if (!active)
            clearCleanupTimer();
    }
}
