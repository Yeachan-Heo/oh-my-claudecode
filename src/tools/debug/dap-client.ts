/**
 * Client of one Debug Adapter Protocol (DAP) connection. Framing is the LSP one: a Content-Length header, a blank
 * line, then the JSON body (see src/tools/lsp/client.ts). Each request gets a seq and a timeout. Events go to
 * `onEvent` and to a queue, so an event that arrives before its waiter is not lost.
 *
 * Transports: stdio (the adapter's stdin and stdout), tcp (the adapter listens on a loopback port that replaces
 * ${port}), and socket (the adapter listens on a unix socket path that replaces ${socket}).
 */
import { spawn, type ChildProcess } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { connect, createServer, type Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Readable, Writable } from 'stream';
import { z } from 'zod';
import { signalAdapter } from '../../acp/client.js';
import { quoteForCmd } from '../../cli/tmux-utils.js';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** How long a socket-mode or tcp-mode adapter has to accept a connection. */
const CONNECT_TIMEOUT_MS = 10_000;
const CONNECT_RETRY_MS = 100;
const MAX_BUFFER_BYTES = 50 * 1024 * 1024;
const MAX_QUEUED_EVENTS = 1_000;
/** Byte budget for events kept for a later waiter: output events already copied into the session must not fill the heap. */
const MAX_QUEUED_EVENT_BYTES = 4 * 1024 * 1024;
const STDERR_TAIL_CHARS = 4_096;
/** Longest wait, once the adapter has exited or its output has ended, for the other one. A grandchild can keep a pipe open. */
const EXIT_DRAIN_MS = 1_000;
/** How long a stopped adapter gets to exit after SIGTERM before the client forces it with SIGKILL. */
const CHILD_KILL_GRACE_MS = 1_000;
/** Placeholders in adapter args, built from parts so the literal does not read as a template. */
export const PORT_PLACEHOLDER = '$' + '{port}';
export const SOCKET_PLACEHOLDER = '$' + '{socket}';

export type ConnectMode = 'stdio' | 'socket' | 'tcp';

export interface DapEvent {
  event: string;
  body: unknown;
}

/** A request or a wait that ran past its limit. Callers that treat a timeout as a result check for this class. */
export class DapTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DapTimeoutError';
  }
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

interface DapMessage {
  seq?: number;
  type?: string;
  command?: string;
  event?: string;
  request_seq?: number;
  success?: boolean;
  message?: string;
  body?: unknown;
}

/** A reverse request must carry a numeric seq; a malformed one is not answered. */
const ReverseRequestSchema = z.object({ seq: z.number().int(), command: z.string().optional() });

interface PendingRequest {
  command: string;
  resolve: (body: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Waiter {
  names: readonly string[];
  resolve: (event: DapEvent) => void;
  reject: (error: Error) => void;
}

interface QueuedEvent {
  event: DapEvent;
  bytes: number;
}

/** One live adapter connection. Create it with spawnDapClient. */
export class DapClient {
  readonly name: string;
  private readonly reader: Readable;
  private readonly writer: Writable;
  private readonly child: ChildProcess;
  private readonly socketDir: string | null;
  private readonly onEvent: ((event: DapEvent) => void) | undefined;
  private readonly onClose: (() => void) | undefined;
  private buffer: Buffer = Buffer.alloc(0);
  private bufferStart = 0;
  private bufferEnd = 0;
  private nextSeq = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly queue: QueuedEvent[] = [];
  private queuedBytes = 0;
  private readonly waiters: Waiter[] = [];
  private stderrTail = '';
  private closed = false;
  private closeReason = '';
  private readerEnded = false;
  private childClosed = false;
  private exitCode: number | null | undefined;
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private stoppingChild: Promise<void> | null = null;
  private disposing: Promise<void> | null = null;

  constructor(
    name: string,
    reader: Readable,
    writer: Writable,
    child: ChildProcess,
    socketDir: string | null,
    options: DapClientOptions,
    initialStderrTail = '',
  ) {
    this.name = name;
    this.reader = reader;
    this.writer = writer;
    this.child = child;
    this.socketDir = socketDir;
    this.onEvent = options.onEvent;
    this.onClose = options.onClose;
    this.stderrTail = initialStderrTail;
    reader.on('data', (chunk: Buffer) => this.handleData(chunk));
    reader.on('error', (error: Error) => this.close(`DAP transport failed: ${error.message}`));
    reader.on('close', () => {
      this.readerEnded = true;
      this.endWhenDrained();
    });
    writer.on('error', (error: Error) => this.close(`DAP transport failed: ${error.message}`));
    child.on('error', (error: Error) => this.close(`DAP adapter ${name} could not start: ${error.message}`));
    // 'exit' can come before the adapter's last output has been read, so it does not end the connection by itself. The
    // connection ends once the reader has ended and the child has closed ('close' comes after the child's stdio has ended).
    child.on('exit', (code: number | null) => {
      this.exitCode = code;
      this.endWhenDrained();
    });
    child.on('close', () => {
      this.childClosed = true;
      this.endWhenDrained();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS);
    });
    // A tcp or socket adapter still writes to stdout; drain it so a full pipe cannot stall the adapter.
    if (child.stdout && child.stdout !== reader) child.stdout.resume();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Send a request and resolve with its body. Rejects on an error response, on a timeout, or when the adapter ends. */
  request(command: string, args?: unknown, timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(this.closeReason));
    return new Promise((resolve, reject) => {
      const seq = this.nextSeq++;
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new DapTimeoutError(`DAP request ${command} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(seq, { command, resolve, reject, timer });
      try {
        this.write({ seq, type: 'request', command, arguments: args });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(seq);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * The next event named in `names`: a queued one if it already came, otherwise the first that arrives.
   * Rejects with DapTimeoutError when none comes within `timeoutMs`.
   */
  waitForEvent(names: readonly string[], timeoutMs: number): Promise<DapEvent> {
    const index = this.queue.findIndex((queued) => names.includes(queued.event.event));
    if (index >= 0) {
      const [queued] = this.queue.splice(index, 1);
      this.queuedBytes -= queued.bytes;
      return Promise.resolve(queued.event);
    }
    if (this.closed) return Promise.reject(new Error(this.closeReason));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        names,
        resolve: (event) => {
          clearTimeout(timer);
          resolve(event);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new DapTimeoutError(`DAP event ${names.join(' or ')} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Drop queued events with these names (used before an action whose result is the next such event). */
  discardEvents(names: readonly string[]): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (!names.includes(this.queue[i].event.event)) continue;
      this.queuedBytes -= this.queue[i].bytes;
      this.queue.splice(i, 1);
    }
  }

  /**
   * Stop the adapter: the connection and the process. Safe to call more than once.
   * The promise resolves once the adapter process has exited.
   */
  dispose(): Promise<void> {
    this.disposing ??= (async () => {
      this.close(`DAP adapter ${this.name} was disposed`);
      try {
        if (this.socketDir) rmSync(this.socketDir, { recursive: true, force: true });
      } finally {
        // The child-exit barrier must hold even when directory cleanup fails, so shutdown can wait for it.
        await this.stopChild();
      }
    })();
    return this.disposing;
  }

  private write(message: Record<string, unknown>): void {
    const body = JSON.stringify(message);
    this.writer.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  private handleData(chunk: Buffer): void {
    this.appendToBuffer(chunk);
    if (this.bufferEnd - this.bufferStart > MAX_BUFFER_BYTES) {
      // Automatic cleanup must not surface a rejection (for example an rmSync EACCES) as an unhandled rejection.
      void this.dispose().catch(() => undefined);
      return;
    }
    for (;;) {
      const available = this.buffer.subarray(this.bufferStart, this.bufferEnd);
      const headerEnd = available.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const match = /Content-Length: (\d+)/i.exec(available.subarray(0, headerEnd).toString('utf8'));
      if (!match) {
        this.bufferStart += headerEnd + 4;
        continue;
      }
      const start = headerEnd + 4;
      const end = start + Number(match[1]);
      if (available.length < end) return;
      const json = available.subarray(start, end).toString('utf8');
      this.bufferStart += end;
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        continue;
      }
      // A framed `null` or a primitive parses fine, but dispatching it would dereference `type` on a non-object.
      if (typeof parsed !== 'object' || parsed === null) continue;
      this.handleMessage(parsed as DapMessage, Buffer.byteLength(json, 'utf8'));
    }
  }

  /** Append a fragment with amortized growth, so a large frame arriving in small chunks is not recopied each time. */
  private appendToBuffer(chunk: Buffer): void {
    if (this.bufferEnd + chunk.length > this.buffer.length) {
      const pending = this.buffer.subarray(this.bufferStart, this.bufferEnd);
      const needed = pending.length + chunk.length;
      if (needed <= this.buffer.length) {
        pending.copy(this.buffer, 0);
      } else {
        const next = Buffer.allocUnsafe(Math.max(this.buffer.length * 2, needed, 64 * 1024));
        pending.copy(next, 0);
        this.buffer = next;
      }
      this.bufferStart = 0;
      this.bufferEnd = pending.length;
    }
    chunk.copy(this.buffer, this.bufferEnd);
    this.bufferEnd += chunk.length;
  }

  private handleMessage(message: DapMessage, frameBytes: number): void {
    if (message.type === 'response') {
      if (message.request_seq === undefined) return;
      const pending = this.pending.get(message.request_seq);
      if (!pending) return;
      this.pending.delete(message.request_seq);
      clearTimeout(pending.timer);
      if (message.success) pending.resolve(message.body);
      else {
        const reason = typeof message.message === 'string' ? message.message : `DAP request ${pending.command} failed`;
        pending.reject(new Error(reason));
      }
      return;
    }
    if (message.type === 'event') {
      this.deliver({ event: message.event ?? '', body: message.body }, frameBytes);
      return;
    }
    if (message.type === 'request') {
      // Reverse requests (runInTerminal, startDebugging) are not supported. Answer them so the adapter does not wait.
      const reverse = ReverseRequestSchema.safeParse(message);
      if (!reverse.success) return;
      const command = reverse.data.command ?? 'request';
      try {
        this.write({
          seq: this.nextSeq++,
          type: 'response',
          request_seq: reverse.data.seq,
          command,
          success: false,
          message: `${command} is not supported`,
        });
      } catch {
        this.close(`DAP adapter ${this.name} sent a reverse request that could not be answered`);
      }
    }
  }

  private deliver(event: DapEvent, frameBytes: number): void {
    try {
      this.onEvent?.(event);
    } catch {
      // A handler that throws must not stop the stream: the event still reaches a waiter or the queue below.
    }
    const index = this.waiters.findIndex((waiter) => waiter.names.includes(event.event));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      waiter.resolve(event);
      return;
    }
    // Keep the newest events within both budgets: a verbose output event must not keep the heap growing past the cap.
    // The frame size bounds what this event can retain, without serializing a body that may be deeply nested.
    this.queue.push({ event, bytes: frameBytes });
    this.queuedBytes += frameBytes;
    while (this.queue.length > MAX_QUEUED_EVENTS) this.dropOldestEvent();
    while (this.queuedBytes > MAX_QUEUED_EVENT_BYTES && this.queue.length > 1) this.dropOldestEvent();
  }

  private dropOldestEvent(): void {
    const dropped = this.queue.shift();
    if (dropped) this.queuedBytes -= dropped.bytes;
  }

  private close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    if (this.endTimer) clearTimeout(this.endTimer);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(reason));
    try {
      this.onClose?.();
    } catch {
      // An observer must not block teardown.
    }
    // The client owns the adapter, so a closed transport must not leave a live child or its pipes behind (a tcp or socket
    // adapter can keep its server running after the connection ends, and a descendant can hold stderr open).
    destroyChildPipes(this.child);
    this.reader.destroy();
    this.writer.destroy();
    void this.stopChild();
  }

  private stopChild(): Promise<void> {
    this.stoppingChild ??= stopChildProcess(this.child);
    return this.stoppingChild;
  }

  /** Ends the connection once the reader and the child are both done, or after EXIT_DRAIN_MS when they are not. */
  private endWhenDrained(): void {
    if (this.closed) return;
    if (this.readerEnded && this.childClosed) {
      this.closeEnded();
      return;
    }
    this.endTimer ??= setTimeout(() => this.closeEnded(), EXIT_DRAIN_MS);
    this.endTimer.unref();
  }

  private closeEnded(): void {
    this.close(
      this.exitCode === undefined
        ? `DAP adapter ${this.name} closed the connection`
        : `DAP adapter exited (code ${String(this.exitCode)})${this.stderrSuffix()}`,
    );
  }

  private stderrSuffix(): string {
    const tail = this.stderrTail.trim();
    return tail ? `: ${tail}` : '';
  }
}

/** Start the adapter for `spec` and connect to it. */
export async function spawnDapClient(spec: DapSpawnSpec, options: DapClientOptions = {}): Promise<DapClient> {
  if (spec.connectMode === 'tcp') return spawnTcp(spec, options);
  if (spec.connectMode === 'socket') return spawnSocket(spec, options);
  const child = startChild(spec.command, spec.args, spec.cwd);
  await waitForSpawn(child, spec.name);
  if (!child.stdin || !child.stdout) {
    child.kill();
    throw new Error(`DAP adapter ${spec.name} has no stdio pipes`);
  }
  return new DapClient(spec.name, child.stdout, child.stdin, child, null, options);
}

<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
/**
 * How to start an adapter command. Windows cannot start a `.cmd` or `.bat` file without a shell, so those go through
 * cmd.exe with every value quoted for it; other commands start directly.
 */
export function adapterInvocation(
  command: string,
  args: readonly string[],
): { command: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) {
    return { command, args: [...args], windowsVerbatimArguments: false };
  }
  const line = [command, ...args].map(quoteAdapterValue).join(' ');
  return {
    command: process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/** quoteForCmd refuses these too; the check here gives a debug adapter message rather than the tmux one. */
function quoteAdapterValue(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error('A DAP adapter command and its arguments cannot contain NUL, CR or LF characters');
  }
  return quoteForCmd(value);
}

||||||| merged common ancestors
=======
/** Starts the adapter process. Call waitForSpawn on it in the same synchronous step, so a failed start has a listener. */
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
function startChild(command: string, args: string[], cwd: string): ChildProcess {
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  const invocation = adapterInvocation(command, args);
  const child = spawn(invocation.command, invocation.args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    // On POSIX the adapter owns a process group, so signalAdapter can kill a launcher's whole tree.
    detached: process.platform !== 'win32',
  });
  // A spawn that fails emits 'error' on the next tick. Until a DapClient takes the child over, nothing else listens, and an
  // unlistened 'error' event is thrown out of the process. connectWithRetry reports the failure from the missing pid.
  // This listener stays for the child's life: killing a child that never started emits a second 'error' (EPERM) before
  // the original spawn error, so a one-shot listener would leave the spawn error unhandled.
  child.on('error', () => undefined);
  return child;
||||||| merged common ancestors
  const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  // A spawn that fails emits 'error' on the next tick. Until a DapClient takes the child over, nothing else listens, and an
  // unlistened 'error' event is thrown out of the process. connectWithRetry reports the failure from the missing pid.
  child.once('error', () => undefined);
  return child;
=======
  return spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

/**
 * Resolves once the adapter process has started. A start that fails (a missing program or working directory) rejects with
 * the reason. The error listener stays on the child, so an 'error' from it cannot be thrown out of the process before a
 * DapClient takes the child over.
 */
function waitForSpawn(child: ChildProcess, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.on('error', (error: Error) => {
      reject(new Error(`DAP adapter ${name} is not running: it did not start (${error.message})`));
    });
  });
}

/** Stops a started adapter. A child that never started has no process to signal. */
function stopChild(child: ChildProcess): void {
  if (child.pid !== undefined) child.kill();
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
}

async function spawnTcp(spec: DapSpawnSpec, options: DapClientOptions): Promise<DapClient> {
  const port = await reservePort();
  const args = spec.args.map((arg) => arg.split(PORT_PLACEHOLDER).join(String(port)));
  const child = startChild(spec.command, args, spec.cwd);
  const startup = drainStartupPipes(child);
  try {
    await waitForSpawn(child, spec.name);
    const socket = await connectWithRetry(() => connect({ host: '127.0.0.1', port }), child, spec.name);
    return new DapClient(spec.name, socket, socket, child, null, options, startup.stop());
  } catch (error) {
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    startup.stop();
    destroyChildPipes(child);
    await stopChildProcess(child);
||||||| merged common ancestors
    child.kill();
=======
    stopChild(child);
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    throw error;
  }
}

async function spawnSocket(spec: DapSpawnSpec, options: DapClientOptions): Promise<DapClient> {
  const dir = mkdtempSync(join(tmpdir(), 'omc-dap-'));
  const socketPath = join(dir, 'dap.sock');
  const args = spec.args.map((arg) => arg.split(SOCKET_PLACEHOLDER).join(socketPath));
  let child: ChildProcess | undefined;
  let startup: ReturnType<typeof drainStartupPipes> | undefined;
  try {
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    child = startChild(spec.command, args, spec.cwd);
    startup = drainStartupPipes(child);
||||||| merged common ancestors
=======
    await waitForSpawn(child, spec.name);
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    const socket = await connectWithRetry(() => connect({ path: socketPath }), child, spec.name);
    return new DapClient(spec.name, socket, socket, child, dir, options, startup.stop());
  } catch (error) {
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    try {
      startup?.stop();
      if (child) {
        destroyChildPipes(child);
        await stopChildProcess(child);
      }
    } catch {
      // Keep the startup error; cleanup below still runs.
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
||||||| merged common ancestors
    child.kill();
    rmSync(dir, { recursive: true, force: true });
=======
    stopChild(child);
    rmSync(dir, { recursive: true, force: true });
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    throw error;
  }
}

/** Release the child's stdio handles; a descendant can inherit one and keep it open after the child exits. */
function destroyChildPipes(child: ChildProcess): void {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/**
 * Stop the adapter's process tree: SIGTERM, then SIGKILL after the grace period. Resolves when the launcher exits, so a failed
 * launch does not leave an unreachable adapter running. A launcher can exit while a descendant stays in its group, so the
 * group gets SIGKILL after the exit too.
 */
function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return Promise.resolve();
  if (child.exitCode !== null || child.signalCode !== null) {
    signalAdapter(child, 'SIGKILL');
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const force = setTimeout(() => signalAdapter(child, 'SIGKILL'), CHILD_KILL_GRACE_MS);
    force.unref();
    child.once('exit', () => {
      clearTimeout(force);
      signalAdapter(child, 'SIGKILL');
      resolve();
    });
    signalAdapter(child, 'SIGTERM');
  });
}

/**
 * Drain the adapter's stdout and stderr from the moment it starts. A tcp or socket adapter writes its startup log before it
 * listens, so without a reader a log larger than the pipe buffer would block it before the connection exists.
 */
function drainStartupPipes(child: ChildProcess): { stop: () => string } {
  let tail = '';
  const onStderr = (chunk: Buffer): void => {
    tail = (tail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS);
  };
  child.stderr?.on('data', onStderr);
  child.stdout?.resume();
  return {
    stop: () => {
      child.stderr?.off('data', onStderr);
      return tail;
    },
  };
}

/** A free loopback port. The port is released before the adapter binds it, as in the other tcp-mode launchers. */
function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Retry the connection until the adapter accepts it, the adapter exits, or `timeoutMs` passes. */
export async function connectWithRetry(
  open: () => Socket,
  child: ChildProcess,
  name: string,
  timeoutMs: number = CONNECT_TIMEOUT_MS,
): Promise<Socket> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`DAP adapter ${name} is not running: it exited before it accepted a connection`);
    }
    const socket = open();
    try {
      await new Promise<void>((resolve, reject) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(() => reject(new Error(`no connection after ${remaining}ms`)), remaining);
        const onError = (error: Error) => {
          clearTimeout(timer);
          reject(error);
        };
        socket.once('error', onError);
        socket.once('connect', () => {
          clearTimeout(timer);
          socket.off('error', onError);
          resolve();
        });
      });
      return socket;
    } catch {
      socket.destroy();
      if (Date.now() >= deadline) {
        throw new Error(`DAP adapter ${name} did not accept a connection within ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_MS));
    }
  }
}
