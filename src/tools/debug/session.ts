/**
 * The debug session of the debug tool. One live session at a time. The session keeps what the tool reads back from
 * DAP events (the last stop, the program output, the breakpoints it has sent) and closes the adapter when it is
 * terminated, after 10 minutes without a tool call, or when the MCP server stops.
 */
import { randomBytes } from 'crypto';
import { DapClient, spawnDapClient, type DapEvent, type DapSpawnSpec } from './dap-client.js';

/** An idle session is closed after this long without a tool call. */
export const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 1000;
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
  private outputChunks: string[] = [];
  private outputBytes = 0;

  private constructor(adapter: string, cwd: string, client: DapClient) {
    this.id = randomBytes(4).toString('hex');
    this.adapter = adapter;
    this.cwd = cwd;
    this.client = client;
  }

  /** Start the adapter. The session routes the adapter's events to itself from the first one. */
  static async open(spec: DapSpawnSpec): Promise<DebugSession> {
    let session: DebugSession | null = null;
    const client = await spawnDapClient(spec, { onEvent: (event) => session?.handleEvent(event) });
    session = new DebugSession(spec.name, spec.cwd, client);
    return session;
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
      case 'stopped':
        this.state = 'stopped';
        if (typeof body.threadId === 'number') this.stoppedThreadId = body.threadId;
        this.stopReason = typeof body.reason === 'string' ? body.reason : 'unknown';
        this.frames = [];
        return;
      case 'continued':
        this.state = 'running';
        this.stoppedThreadId = undefined;
        this.stopReason = undefined;
        return;
      case 'terminated':
      case 'exited':
        this.state = 'terminated';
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
    return this.outputChunks.join('');
  }

  dispose(): void {
    this.state = 'terminated';
    this.client.dispose();
  }

  private appendOutput(text: string): void {
    this.outputChunks.push(text);
    this.outputBytes += Buffer.byteLength(text);
    while (this.outputBytes > MAX_OUTPUT_BYTES && this.outputChunks.length > 1) {
      const dropped = this.outputChunks.shift() ?? '';
      this.outputBytes -= Buffer.byteLength(dropped);
    }
    if (this.outputBytes > MAX_OUTPUT_BYTES && this.outputChunks.length === 1) {
      const bytes = Buffer.from(this.outputChunks[0], 'utf8');
      const kept = bytes.subarray(bytes.length - MAX_OUTPUT_BYTES).toString('utf8');
      this.outputChunks = [kept];
      this.outputBytes = Buffer.byteLength(kept);
    }
  }
}

let active: DebugSession | null = null;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;
let sessionStarting = false;

/** The session the tools act on, or null. */
export function currentSession(): DebugSession | null {
  return active;
}

/** The live session, marked as used. Throws when there is none. */
export function requireSession(): DebugSession {
  if (!active) throw new Error('No active debug session. Launch or attach first.');
  active.touch();
  return active;
}

/**
 * Before a launch or an attach: refuses when a live session exists or another start is in flight, and forgets a dead session.
 * @throws Error when a live session is still open or a start is already in flight.
 */
export function assertNoLiveSession(): void {
  if (sessionStarting) throw new Error('A debug session is already starting. Wait for it to finish before launching another.');
  if (!active) return;
  if (active.isLive) {
    throw new Error(`Debug session ${active.id} is still active. Terminate it before launching another.`);
  }
  active.dispose();
  active = null;
}

/** Reserve the one session slot across the asynchronous adapter startup. */
export function beginSessionStart(): void {
  assertNoLiveSession();
  sessionStarting = true;
}

/** Release a startup reservation when the adapter could not be opened. */
export function releaseSessionStart(): void {
  sessionStarting = false;
}

/** Make `session` the current one and start the idle check. */
export function setActiveSession(session: DebugSession): void {
  sessionStarting = false;
  active = session;
  if (!cleanupTimer) {
    cleanupTimer = setInterval(() => {
      if (active && Date.now() - active.lastUsed > IDLE_TIMEOUT_MS) endSession(active);
    }, CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();
  }
}

/** Close `session` and forget it if it is the current one. Safe to call more than once. */
export function endSession(session: DebugSession): void {
  if (active === session) {
    active = null;
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }
  session.dispose();
}

/** Close the session and its adapter. The MCP server calls this when it stops. */
export function shutdownDebugSessions(): void {
  if (active) endSession(active);
}
