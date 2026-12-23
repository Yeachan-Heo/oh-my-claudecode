/**
 * The debug session of the debug tool. One live session at a time. The session keeps what the tool reads back from
 * DAP events (the last stop, the program output, the breakpoints it has sent) and closes the adapter when it is
 * terminated, after 10 minutes without a tool call, or in shutdownDebugSessions.
 */
import { randomBytes } from 'crypto';
import { DapClient, spawnDapClient, type DapEvent, type DapSpawnSpec } from './dap-client.js';

/** An idle session is closed after this long without a tool call. */
export const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 1000;
/** How long a session waits for the adapter to answer disconnect before it stops the adapter anyway. */
const DISCONNECT_TIMEOUT_MS = 2_000;
/** The program output kept for the output action; older bytes are dropped first. */
const MAX_OUTPUT_BYTES = 128 * 1024;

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

export class DebugSession {
  readonly id: string;
  readonly adapter: string;
  readonly cwd: string;
  readonly client: DapClient;
  state: SessionState = 'running';
  /** launched: the adapter started the program, so terminate ends it. attached: terminate leaves the process running. */
  mode: 'launched' | 'attached' = 'launched';
  capabilities: Record<string, unknown> = {};
  stoppedThreadId: number | undefined;
  stopReason: string | undefined;
  frames: FrameRef[] = [];
  lastUsed = Date.now();
  readonly sourceBreakpoints = new Map<string, SourceBreakpoint[]>();
  functionBreakpoints: NamedBreakpoint[] = [];
  instructionBreakpoints: InstructionBreakpoint[] = [];
  dataBreakpoints: DataBreakpoint[] = [];
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  private outputChunks: Buffer[] = [];
  private outputStart = 0;
  private outputHeadOffset = 0;
||||||| merged common ancestors
  private outputChunks: string[] = [];
=======
  /** The access types each data id listed in data_breakpoint_info, checked by set_data_breakpoint. */
  readonly dataAccessTypes = new Map<string, string[]>();
  private outputChunks: string[] = [];
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
  private outputBytes = 0;
  private readonly stoppedThreads = new Map<number, string | undefined>();
  private allThreadsStopped = false;
  private disposing: Promise<void> | null = null;
  /** Ends the adapter when this process exits, so a server with no shutdown hook does not leave it running. */
  private readonly onExit = (): void => {
    this.client.dispose();
  };

  private constructor(adapter: string, cwd: string, client: DapClient) {
    this.id = randomBytes(4).toString('hex');
    this.adapter = adapter;
    this.cwd = cwd;
    this.client = client;
  }

  /** Start the adapter. The session routes the adapter's events to itself from the first one. */
  static async open(spec: DapSpawnSpec): Promise<DebugSession> {
    let session: DebugSession | null = null;
    const client = await spawnDapClient(spec, {
      onEvent: (event) => session?.handleEvent(event),
      onClose: () => session?.handleClientClosed(),
    });
    session = new DebugSession(spec.name, spec.cwd, client);
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    // The child can fail on nextTick, before this await resumes, so the onClose observer may have seen no session yet.
    if (client.isClosed) session.handleClientClosed();
||||||| merged common ancestors
=======
    process.once('exit', session.onExit);
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    return session;
  }

  /** The client closed for good: no later stop or output can arrive, so do not keep reporting a live program. */
  private handleClientClosed(): void {
    this.state = 'terminated';
    this.clearStops();
  }

  private clearStops(): void {
    this.stoppedThreads.clear();
    this.allThreadsStopped = false;
    this.stoppedThreadId = undefined;
    this.stopReason = undefined;
  }

  touch(): void {
    this.lastUsed = Date.now();
  }

  /** Whether the adapter can still take requests. */
  get isLive(): boolean {
    return this.state !== 'terminated' && !this.client.isClosed;
  }

  handleEvent(event: DapEvent): void {
    const body = (event.body ?? {}) as Record<string, unknown>;
    switch (event.event) {
      case 'stopped': {
        const reason = typeof body.reason === 'string' ? body.reason : 'unknown';
        const threadId = typeof body.threadId === 'number' ? body.threadId : undefined;
        if (threadId === undefined) this.stoppedThreads.clear();
        else this.stoppedThreads.set(threadId, reason);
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
        if (threadId === undefined) return;
        this.stoppedThreads.delete(threadId);
        if (this.stoppedThreads.size === 0) {
          if (this.allThreadsStopped) {
            // Other threads are still stopped, but the adapter has not named one; do not claim the session is running.
            this.stoppedThreadId = undefined;
            this.stopReason = undefined;
          } else {
            this.clearStops();
            this.state = 'running';
          }
          this.frames = [];
        } else if (this.stoppedThreadId === threadId) {
          // Fall back to the most recent remaining stop, so a different stopped thread stays visible.
          const [lastId, lastReason] = [...this.stoppedThreads.entries()].at(-1)!;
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
        if (typeof body.output === 'string') this.appendOutput(body.output);
        return;
      default:
        return;
    }
  }

  /** The program output kept so far (the newest MAX_OUTPUT_BYTES). */
  outputText(): string {
    const parts: Buffer[] = [];
    if (this.outputStart < this.outputChunks.length) {
      parts.push(this.outputChunks[this.outputStart].subarray(this.outputHeadOffset));
      for (let i = this.outputStart + 1; i < this.outputChunks.length; i++) parts.push(this.outputChunks[i]);
    }
    return Buffer.concat(parts).toString('utf8');
  }

  /**
   * End the session: ask the adapter to disconnect, which ends a launched program and leaves an attached one running,
   * then stop the adapter. Safe to call more than once.
   */
  dispose(): Promise<void> {
    this.disposing ??= this.disconnect();
    return this.disposing;
  }

  private async disconnect(): Promise<void> {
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

  private appendOutput(text: string): void {
    // An empty chunk would add an array entry that contributes no bytes, so the cap below would never prune it.
    if (text.length === 0) return;
    let bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_OUTPUT_BYTES) {
      // Keep only the bounded tail of an oversized event, so the discarded prefix is not pinned. Older output is
      // dropped entirely: after a character-boundary cut the tail is a contiguous suffix, and older chunks are not.
      let cut = bytes.length - MAX_OUTPUT_BYTES;
      while (cut < bytes.length && (bytes[cut] & 0xc0) === 0x80) cut++;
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
      while (cut < oldest.length && (oldest[cut] & 0xc0) === 0x80) cut++;
      this.outputBytes -= cut - this.outputHeadOffset;
      this.outputHeadOffset = cut;
    }
    if (this.outputStart > 1_024 && this.outputStart * 2 > this.outputChunks.length) {
      this.outputChunks = this.outputChunks.slice(this.outputStart);
      this.outputStart = 0;
    }
  }
}

let active: DebugSession | null = null;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;
/** The startup reservation from beginSessionStart, until setActiveSession takes it, releaseSessionStart returns it, or a shutdown revokes it. */
let pendingStart: SessionStartReservation | null = null;
let shuttingDown = false;
/** Disposals that were started without an await, such as the idle check's, so shutdown can wait for them too. */
const disposals = new Set<Promise<void>>();

/** Start a disposal whose result nobody awaits; the tracked promise never rejects, so it cannot go unhandled. */
function retireSession(session: DebugSession): void {
  const settled = session.dispose().catch(() => undefined);
  const tracked = settled.finally(() => {
    disposals.delete(tracked);
  });
  disposals.add(tracked);
}

/** Await a disposal and record it. The returned promise rejects like dispose(), for callers that await cleanup. */
function disposeSession(session: DebugSession): Promise<void> {
  const disposal = session.dispose();
  const tracked = disposal.catch(() => undefined).finally(() => {
    disposals.delete(tracked);
  });
  disposals.add(tracked);
  return disposal;
}

function clearCleanupTimer(): void {
  if (!cleanupTimer) return;
  clearInterval(cleanupTimer);
  cleanupTimer = null;
}

/** The session the tools act on, or null. */
export function currentSession(): DebugSession | null {
  return active;
}

/** The live session, marked as used. Throws when there is none. */
export function requireSession(): DebugSession {
  if (!active) throw new Error('No active debug session. Launch first.');
  active.touch();
  return active;
}

/**
 * Before a launch or an attach: refuses when a live session exists or another start is in flight, and forgets a dead one.
 * @throws Error when a live session is still open or a start is already in flight.
 */
export function assertNoLiveSession(): void {
  if (pendingStart) throw new Error('A debug session is already starting. Wait for it to finish before launching another.');
  if (!active) return;
  if (active.isLive) {
    throw new Error(`Debug session ${active.id} is still active. Terminate it before launching another.`);
  }
  retireSession(active);
  active = null;
  clearCleanupTimer();
}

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
export function beginSessionStart(): SessionStartReservation {
  if (shuttingDown) throw new Error('Debug sessions are shutting down. Launch is refused.');
  assertNoLiveSession();
  const reservation: SessionStartReservation = { slot: 'debug-session' };
  pendingStart = reservation;
  return reservation;
}

/** Give back a reservation whose session will not become active. A reservation that is no longer held does nothing. */
export function releaseSessionStart(reservation: SessionStartReservation): void {
  if (pendingStart === reservation) pendingStart = null;
}

/**
 * Make `session` the current one, through the reservation its start began with, and start the idle check.
 * @throws Error when the reservation was released or revoked by a shutdown. `session` is closed then, so a late start cannot leak its adapter.
 */
export function setActiveSession(reservation: SessionStartReservation, session: DebugSession): void {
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
export async function endSession(session: DebugSession): Promise<void> {
  if (active === session) {
    active = null;
    clearCleanupTimer();
  }
  await disposeSession(session);
}

/**
 * Close the current session and its adapter, and wait for every disposal that is still running.
 * Nothing on this branch calls it yet: PR 12 wires it to the MCP server's stop.
 */
export async function shutdownDebugSessions(): Promise<void> {
  shuttingDown = true;
  // Revoked, not awaited: a start that is still opening may take as long as its adapter, and the session it opens is closed in setActiveSession.
  pendingStart = null;
  try {
    for (;;) {
      if (active) await endSession(active);
      if (disposals.size > 0) {
        await Promise.all(disposals);
        continue;
      }
      if (!active) return;
    }
  } finally {
    shuttingDown = false;
    if (!active) clearCleanupTimer();
  }
}
