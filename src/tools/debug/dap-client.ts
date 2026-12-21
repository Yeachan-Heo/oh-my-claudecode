/**
 * Client of one Debug Adapter Protocol (DAP) connection. Framing is the LSP one: a Content-Length header, a blank
 * line, then the JSON body (see src/tools/lsp/client.ts). Each request gets a seq and a timeout. Events go to
 * `onEvent` and to a queue, so an event that arrives before its waiter is not lost.
 *
 * Transports: stdio (the adapter's stdin and stdout), tcp (the adapter listens on a loopback port that replaces
 * ${port}), and socket (the adapter listens on a unix socket path that replaces ${socket}).
 */
import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { connect, createServer, type Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Readable, Writable } from 'stream';
import { signalAdapter } from '../../acp/client.js';
import { quoteForCmd } from '../../cli/tmux-utils.js';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** How long a socket-mode or tcp-mode adapter has to accept a connection. */
const CONNECT_TIMEOUT_MS = 10_000;
const CONNECT_RETRY_MS = 100;
const MAX_BUFFER_BYTES = 50 * 1024 * 1024;
const MAX_QUEUED_EVENTS = 1_000;
const STDERR_TAIL_CHARS = 4_096;
/** Longest wait, once the adapter has exited or its output has ended, for the other one. A grandchild can keep a pipe open. */
const EXIT_DRAIN_MS = 1_000;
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

/** One live adapter connection. Create it with spawnDapClient. */
export class DapClient {
  readonly name: string;
  private readonly reader: Readable;
  private readonly writer: Writable;
  private readonly child: ChildProcess;
  private readonly socketDir: string | null;
  private readonly onEvent: ((event: DapEvent) => void) | undefined;
  private buffer: Buffer = Buffer.alloc(0);
  private nextSeq = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly queue: DapEvent[] = [];
  private readonly waiters: Waiter[] = [];
  private stderrTail = '';
  private closed = false;
  private closeReason = '';
  private readerEnded = false;
  private childClosed = false;
  private exitCode: number | null | undefined;
  private endTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    name: string,
    reader: Readable,
    writer: Writable,
    child: ChildProcess,
    socketDir: string | null,
    options: DapClientOptions,
  ) {
    this.name = name;
    this.reader = reader;
    this.writer = writer;
    this.child = child;
    this.socketDir = socketDir;
    this.onEvent = options.onEvent;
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
    const index = this.queue.findIndex((event) => names.includes(event.event));
    if (index >= 0) {
      const [event] = this.queue.splice(index, 1);
      return Promise.resolve(event);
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
      if (names.includes(this.queue[i].event)) this.queue.splice(i, 1);
    }
  }

  /** Stop the adapter: the connection and the process tree. Safe to call more than once. */
  dispose(): void {
    this.close(`DAP adapter ${this.name} was disposed`);
    // The launcher can be gone while its group still holds the adapter; signal the owned group anyway.
    signalAdapter(this.child, 'SIGKILL');
    this.writer.destroy();
    this.reader.destroy();
    if (this.socketDir) rmSync(this.socketDir, { recursive: true, force: true });
  }

  private write(message: Record<string, unknown>): void {
    const body = JSON.stringify(message);
    this.writer.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      this.dispose();
      return;
    }
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const match = /Content-Length: (\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString('utf8'));
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const start = headerEnd + 4;
      const end = start + Number(match[1]);
      if (this.buffer.length < end) return;
      const json = this.buffer.subarray(start, end).toString('utf8');
      this.buffer = this.buffer.subarray(end);
      let message: DapMessage;
      try {
        const parsed: unknown = JSON.parse(json);
        // A frame that is not a JSON object is not a DAP message. A buggy adapter can send `null`, which would throw
        // out of this stream listener when handleMessage reads its type; skip such a frame like a malformed one.
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
        message = parsed as DapMessage;
      } catch {
        continue;
      }
      this.handleMessage(message);
    }
  }

  private handleMessage(message: DapMessage): void {
    if (message.type === 'response') {
      if (message.request_seq === undefined) return;
      const pending = this.pending.get(message.request_seq);
      if (!pending) return;
      this.pending.delete(message.request_seq);
      clearTimeout(pending.timer);
      if (message.success) pending.resolve(message.body);
      else pending.reject(new Error(message.message ?? `DAP request ${pending.command} failed`));
      return;
    }
    if (message.type === 'event') {
      this.deliver({ event: message.event ?? '', body: message.body });
      return;
    }
    if (message.type === 'request') {
      // Reverse requests (runInTerminal, startDebugging) are not supported. Answer them so the adapter does not wait.
      this.write({
        seq: this.nextSeq++,
        type: 'response',
        request_seq: message.seq,
        command: message.command,
        success: false,
        message: `${message.command ?? 'request'} is not supported`,
      });
    }
  }

  private deliver(event: DapEvent): void {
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
    this.queue.push(event);
    if (this.queue.length > MAX_QUEUED_EVENTS) this.queue.shift();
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
  if (!child.stdin || !child.stdout) {
    child.kill();
    throw new Error(`DAP adapter ${spec.name} has no stdio pipes`);
  }
  return new DapClient(spec.name, child.stdout, child.stdin, child, null, options);
}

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

function startChild(command: string, args: string[], cwd: string): ChildProcess {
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
}

/**
 * tcp and socket adapters can write startup logs before they listen. Drain both pipes until the connection exists, or a
 * full pipe blocks the adapter before it accepts a connection; the DAP channel of those modes is the socket, not stdio.
 */
function drainBeforeConnect(child: ChildProcess): void {
  child.stdout?.resume();
  child.stderr?.resume();
}

/** Kill the adapter's process tree and wait for the launcher to exit, so a failed start leaves no live adapter. */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  const exited =
    child.exitCode === null && child.signalCode === null ? once(child, 'exit') : Promise.resolve();
  // The launcher can already be gone while a descendant remains in its group.
  signalAdapter(child, 'SIGKILL');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000))]);
}

async function spawnTcp(spec: DapSpawnSpec, options: DapClientOptions): Promise<DapClient> {
  const port = await reservePort();
  const args = spec.args.map((arg) => arg.split(PORT_PLACEHOLDER).join(String(port)));
  const child = startChild(spec.command, args, spec.cwd);
  drainBeforeConnect(child);
  try {
    const socket = await connectWithRetry(() => connect({ host: '127.0.0.1', port }), child, spec.name);
    return new DapClient(spec.name, socket, socket, child, null, options);
  } catch (error) {
    await stopChild(child).catch(() => undefined);
    throw error;
  }
}

async function spawnSocket(spec: DapSpawnSpec, options: DapClientOptions): Promise<DapClient> {
  const dir = mkdtempSync(join(tmpdir(), 'omc-dap-'));
  const socketPath = join(dir, 'dap.sock');
  const args = spec.args.map((arg) => arg.split(SOCKET_PLACEHOLDER).join(socketPath));
  let child: ChildProcess | undefined;
  try {
    child = startChild(spec.command, args, spec.cwd);
    drainBeforeConnect(child);
    const socket = await connectWithRetry(() => connect({ path: socketPath }), child, spec.name);
    return new DapClient(spec.name, socket, socket, child, dir, options);
  } catch (error) {
    try {
      if (child) await stopChild(child);
    } catch {
      // Keep the startup error; cleanup below still runs.
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    throw error;
  }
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
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`DAP adapter ${name} is not running: it did not start, or it exited before it accepted a connection`);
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
