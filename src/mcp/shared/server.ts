/**
 * One stdio MCP server child shared by many client sessions.
 *
 * Each session speaks newline-delimited JSON-RPC over its own streams. The server keeps one child, rewrites request ids
 * and progress tokens so sessions cannot collide, and routes every answer, progress report and cancellation to the
 * session that made the call. The child is restarted after it exits; three exits within a minute pause restarts for a
 * minute. Sockets, locks and the stdio bridge are added around this class by the caller.
 */
import type { EventEmitter } from 'node:events';
import { closeSync, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, writeSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { dirname } from 'node:path';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';

const MAX_SESSIONS = 256;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
const CALL_TIMEOUT_MS = 30 * 60 * 1000;
const START_TIMEOUT_MS = 2 * 60 * 1000;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEATH_WINDOW_MS = 60 * 1000;
const DEATHS_BEFORE_PAUSE = 3;
const PAUSE_MS = 60 * 1000;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const SERVER_ERROR = -32000;
const CALL_LOST = -32001;

const LIST_CHANGED = new Set([
  'notifications/tools/list_changed',
  'notifications/resources/list_changed',
  'notifications/prompts/list_changed',
]);

type Timer = ReturnType<typeof setTimeout>;
type JsonObject = Record<string, unknown>;
type JsonRpcId = string | number;

/** A session's two byte streams: client to server, and server to client. */
export interface SharedSessionStreams {
  readonly input: Readable;
  readonly output: Writable;
}

/** The child process. A `spawn` call with piped stdio satisfies this shape. */
export interface SharedChild extends EventEmitter {
  readonly pid?: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface SharedMcpServerOptions {
  readonly name: string;
  /** New sessions. The server ends when no session is open for 10 minutes or when `stop()` is called. */
  readonly sessions: AsyncIterable<SharedSessionStreams>;
  /** Starts the child. Called again after the child exits, within the restart limits. */
  readonly spawnChild: () => SharedChild;
  /** Log of child stderr and lifecycle events. */
  readonly logPath: string;
}

interface Session {
  readonly id: number;
  readonly streams: SharedSessionStreams;
  readonly feed: (chunk: Buffer) => void;
  /** Child request id of each call this session waits for, keyed by the session's own id. */
  readonly calls: Map<string, number>;
  closed: boolean;
}

interface ClientRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: unknown;
}

interface Queued {
  readonly session: Session;
  readonly request: ClientRequest;
}

interface PendingCall {
  readonly sessionId: number;
  readonly id: JsonRpcId;
  readonly progressToken: number | undefined;
  readonly timer: Timer;
}

export class SharedMcpServer {
  private readonly name: string;
  private readonly sessionSource: AsyncIterable<SharedSessionStreams>;
  private readonly spawnChild: () => SharedChild;
  private readonly logPath: string;
  private readonly log: BoundedLog;

  private readonly sessions = new Map<number, Session>();
  private readonly pending = new Map<number, PendingCall>();
  private readonly progressOwners = new Map<number, { sessionId: number; token: JsonRpcId }>();
  private queue: Queued[] = [];
  private nextSessionId = 1;
  private nextRequestId = 1;
  private nextProgressToken = 1;

  private child: SharedChild | null = null;
  /** Set once the child has answered initialize. Every session receives this result. */
  private initResult: JsonObject | null = null;
  private initRequestId = 0;
  private startTimer: Timer | undefined;
  private deaths: number[] = [];
  private paused = false;
  private pauseTimer: Timer | undefined;
  private idleTimer: Timer | undefined;
  private listChangedDue = false;

  private stopped = false;
  private finish: { resolve: () => void; reject: (error: Error) => void } | undefined;

  constructor(options: SharedMcpServerOptions) {
    this.name = options.name;
    this.sessionSource = options.sessions;
    this.spawnChild = options.spawnChild;
    this.logPath = options.logPath;
    this.log = new BoundedLog(options.logPath);
  }

  /** Starts the child and accepts sessions. Resolves when the server stops; rejects when the child's protocol is unsupported. */
  run(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.finish = { resolve, reject };
      this.startChild();
      this.armIdle();
      void this.consumeSessions();
    });
  }

  /** Stops the server: closes every session, ends the child, and does not wait for the session source to end. */
  stop(): void {
    this.shutdown(undefined);
  }

  private async consumeSessions(): Promise<void> {
    try {
      for await (const streams of this.sessionSource) {
        if (this.stopped) break;
        this.attach(streams);
      }
    } catch (error) {
      this.shutdown(toError(error));
    }
  }

  private attach(streams: SharedSessionStreams): void {
    if (this.sessions.size >= MAX_SESSIONS) {
      streams.output.end(`${JSON.stringify(errorMessage(null, SERVER_ERROR, `The shared MCP server "${this.name}" already has ${MAX_SESSIONS} sessions.`))}\n`);
      streams.input.destroy();
      return;
    }
    const session: Session = {
      id: this.nextSessionId++,
      streams,
      calls: new Map(),
      closed: false,
      feed: createLineReader(
        (line) => this.onSessionLine(session, line),
        () => this.onSessionOverflow(session),
      ),
    };
    this.sessions.set(session.id, session);
    this.disarmIdle();
    streams.input.on('data', (chunk: Buffer) => session.feed(chunk));
    const close = (): void => this.closeSession(session);
    streams.input.on('end', close);
    streams.input.on('close', close);
    streams.input.on('error', close);
    streams.output.on('error', close);
  }

  private closeSession(session: Session): void {
    if (session.closed) return;
    session.closed = true;
    this.sessions.delete(session.id);
    this.queue = this.queue.filter((queued) => queued.session !== session);
    const child = this.child;
    for (const childId of session.calls.values()) {
      if (child !== null && this.pending.has(childId)) {
        this.writeChild(child, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: childId, reason: 'client disconnected' } });
      }
    }
    session.calls.clear();
    session.streams.input.destroy();
    session.streams.output.end();
    if (this.sessions.size === 0) this.armIdle();
  }

  private onSessionOverflow(session: Session): void {
    this.fail(session, null, INVALID_REQUEST, `A request line is longer than ${MAX_LINE_BYTES} bytes.`);
    this.closeSession(session);
  }

  private onSessionLine(session: Session, line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.fail(session, null, PARSE_ERROR, 'Parse error');
      return;
    }
    if (!isObject(value)) {
      this.fail(session, null, INVALID_REQUEST, 'Invalid request');
      return;
    }
    // A message without a method is a response to a request the server never sent to clients; it has no owner and is dropped.
    if (typeof value.method !== 'string') return;
    if (value.id === undefined) {
      this.onSessionNotification(session, value.method, value.params);
      return;
    }
    if (!isId(value.id)) {
      this.fail(session, null, INVALID_REQUEST, 'Invalid request id');
      return;
    }
    this.onSessionRequest(session, { id: value.id, method: value.method, params: value.params });
  }

  private onSessionNotification(session: Session, method: string, params: unknown): void {
    // Each session's initialized notification is answered by the server's own; the child gets exactly one.
    if (method === 'notifications/initialized') return;
    if (method === 'notifications/cancelled') {
      this.onCancel(session, params);
      return;
    }
    const child = this.child;
    if (child !== null && this.initResult !== null) this.writeChild(child, { jsonrpc: '2.0', method, params });
  }

  private onSessionRequest(session: Session, request: ClientRequest): void {
    // Answered here so the child never sees it; the bridge answers it too, before any session exists.
    if (request.method === 'server/discover') {
      this.fail(session, request.id, METHOD_NOT_FOUND, 'Method not found');
      return;
    }
    if (this.paused) {
      this.fail(session, request.id, CALL_LOST, this.keepsExitingMessage());
      return;
    }
    if (this.child !== null && this.initResult !== null) {
      this.dispatch(session, request);
      return;
    }
    this.queue.push({ session, request });
    this.startChild();
  }

  /** Sends one request to the ready child. The caller checks that the child is ready. */
  private dispatch(session: Session, request: ClientRequest): void {
    const child = this.child;
    const init = this.initResult;
    if (child === null || init === null) return;
    if (request.method === 'initialize') {
      this.respond(session, request.id, init);
      return;
    }
    const childId = this.nextRequestId++;
    let params = request.params;
    let progressToken: number | undefined;
    const sessionToken = progressTokenOf(params);
    if (sessionToken !== undefined && isObject(params)) {
      progressToken = this.nextProgressToken++;
      this.progressOwners.set(progressToken, { sessionId: session.id, token: sessionToken });
      const meta = isObject(params._meta) ? params._meta : {};
      params = { ...params, _meta: { ...meta, progressToken } };
    }
    const timer = setTimeout(() => this.timeoutCall(childId), CALL_TIMEOUT_MS);
    this.pending.set(childId, { sessionId: session.id, id: request.id, progressToken, timer });
    session.calls.set(idKey(request.id), childId);
    this.writeChild(child, { jsonrpc: '2.0', id: childId, method: request.method, params });
  }

  private onCancel(session: Session, params: unknown): void {
    if (!isObject(params) || !isId(params.requestId)) return;
    const key = idKey(params.requestId);
    // A request still queued was never sent; dropping it sends no answer, as cancellation requires.
    const queued = this.queue.findIndex((item) => item.session === session && idKey(item.request.id) === key);
    if (queued !== -1) {
      this.queue.splice(queued, 1);
      return;
    }
    const childId = session.calls.get(key);
    const child = this.child;
    if (childId === undefined || child === null) return;
    this.writeChild(child, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { ...params, requestId: childId } });
  }

  private onChildLine(child: SharedChild, line: string): void {
    if (child !== this.child) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.log.event('child sent a line that is not JSON; it was dropped');
      return;
    }
    if (!isObject(value)) return;
    if (typeof value.method === 'string') {
      if (value.id !== undefined) {
        // The server asks clients for nothing, so any request from the child is refused.
        this.writeChild(child, { jsonrpc: '2.0', id: value.id, error: errorObject(METHOD_NOT_FOUND, 'Method not found') });
        return;
      }
      this.onChildNotification(value.method, value.params);
      return;
    }
    if (this.initResult === null && value.id === this.initRequestId) {
      this.onInitialize(child, value);
      return;
    }
    if (typeof value.id === 'number') this.onChildResponse(value.id, value);
  }

  private onInitialize(child: SharedChild, response: JsonObject): void {
    clearTimeout(this.startTimer);
    this.startTimer = undefined;
    const result = response.result;
    if (!isObject(result) || typeof result.protocolVersion !== 'string') {
      this.childDied(child, 'answered initialize without a result');
      return;
    }
    const version = result.protocolVersion;
    const supported: readonly string[] = SUPPORTED_PROTOCOL_VERSIONS;
    if (!supported.includes(version)) {
      this.shutdown(new Error(`The shared MCP server "${this.name}" uses protocol version ${version}, which this OMC does not support.`));
      return;
    }
    this.initResult = sharedInitResult(result);
    this.writeChild(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
    this.log.event(`ready with protocol ${version}`);
    if (this.listChangedDue) {
      this.listChangedDue = false;
      const capabilities: JsonObject = isObject(this.initResult.capabilities) ? this.initResult.capabilities : {};
      for (const kind of ['tools', 'resources', 'prompts']) {
        if (capabilities[kind] !== undefined) this.broadcast(`notifications/${kind}/list_changed`);
      }
    }
    const queued = this.queue;
    this.queue = [];
    for (const item of queued) {
      if (!item.session.closed) this.dispatch(item.session, item.request);
    }
  }

  private onChildResponse(childId: number, response: JsonObject): void {
    const call = this.pending.get(childId);
    // A call that was cancelled, timed out or whose session has gone is no longer pending; its answer is dropped.
    if (call === undefined) return;
    this.finishCall(childId, call);
    const session = this.sessions.get(call.sessionId);
    if (session === undefined) return;
    const outcome = response.error !== undefined ? { error: response.error } : { result: response.result };
    this.writeSession(session, { jsonrpc: '2.0', id: call.id, ...outcome });
  }

  private onChildNotification(method: string, params: unknown): void {
    if (method === 'notifications/progress') {
      if (!isObject(params) || typeof params.progressToken !== 'number') return;
      const owner = this.progressOwners.get(params.progressToken);
      if (owner === undefined) return;
      const session = this.sessions.get(owner.sessionId);
      if (session !== undefined) {
        this.writeSession(session, { jsonrpc: '2.0', method, params: { ...params, progressToken: owner.token } });
      }
      return;
    }
    if (LIST_CHANGED.has(method)) this.broadcast(method);
  }

  private timeoutCall(childId: number): void {
    const call = this.pending.get(childId);
    if (call === undefined) return;
    this.finishCall(childId, call);
    const child = this.child;
    if (child !== null) {
      this.writeChild(child, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: childId, reason: 'timed out' } });
    }
    const session = this.sessions.get(call.sessionId);
    if (session !== undefined) {
      this.fail(session, call.id, CALL_LOST, `The shared MCP server "${this.name}" did not answer within 30 minutes.`);
    }
  }

  private finishCall(childId: number, call: PendingCall): void {
    clearTimeout(call.timer);
    this.pending.delete(childId);
    if (call.progressToken !== undefined) this.progressOwners.delete(call.progressToken);
    const session = this.sessions.get(call.sessionId);
    const key = idKey(call.id);
    if (session?.calls.get(key) === childId) session.calls.delete(key);
  }

  private startChild(): void {
    if (this.child !== null || this.paused || this.stopped) return;
    let child: SharedChild;
    try {
      child = this.spawnChild();
    } catch (error) {
      this.log.event(`child did not start: ${errorCode(error)}`);
      this.recordDeath();
      return;
    }
    this.child = child;
    this.log.event(child.pid === undefined ? 'child started' : `child started with pid ${child.pid}`);
    child.stdin.on('error', (error: unknown) => this.log.event(`write to child failed: ${errorCode(error)}`));
    const readLines = createLineReader(
      (line) => this.onChildLine(child, line),
      () => this.childDied(child, 'wrote a line that is too long'),
    );
    child.stdout.on('data', (chunk: Buffer) => readLines(chunk));
    child.stderr.on('data', (chunk: Buffer) => this.log.write(chunk));
    child.once('error', (error: unknown) => this.childDied(child, `failed with ${errorCode(error)}`));
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      this.childDied(child, `exited with code ${code ?? 'none'} and signal ${signal ?? 'none'}`);
    });
    this.initRequestId = this.nextRequestId++;
    this.writeChild(child, {
      jsonrpc: '2.0',
      id: this.initRequestId,
      method: 'initialize',
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'omc-mcp-shared', version: '1' },
      },
    });
    this.startTimer = setTimeout(() => this.childDied(child, 'did not answer initialize within 2 minutes'), START_TIMEOUT_MS);
  }

  /** Handles the child's exit once. Calls it had in flight fail; none of them is sent again. */
  private childDied(child: SharedChild, reason: string): void {
    if (child !== this.child) return;
    this.child = null;
    this.initResult = null;
    clearTimeout(this.startTimer);
    this.startTimer = undefined;
    child.kill();
    this.log.event(`child ${reason}`);
    const lost = [...this.pending.values()];
    this.pending.clear();
    this.progressOwners.clear();
    for (const session of this.sessions.values()) session.calls.clear();
    for (const call of lost) {
      clearTimeout(call.timer);
      const session = this.sessions.get(call.sessionId);
      if (session !== undefined) this.fail(session, call.id, CALL_LOST, this.stoppedMessage());
    }
    this.listChangedDue = true;
    this.recordDeath();
  }

  private recordDeath(): void {
    const now = Date.now();
    this.deaths = this.deaths.filter((at) => now - at < DEATH_WINDOW_MS);
    this.deaths.push(now);
    if (this.deaths.length >= DEATHS_BEFORE_PAUSE) {
      this.pause();
      return;
    }
    if (this.sessions.size > 0) this.startChild();
  }

  private pause(): void {
    this.deaths = [];
    this.paused = true;
    this.log.event(`restarts paused for ${PAUSE_MS / 1000} s after ${DEATHS_BEFORE_PAUSE} exits`);
    for (const queued of this.queue.splice(0)) {
      this.fail(queued.session, queued.request.id, CALL_LOST, this.keepsExitingMessage());
    }
    this.pauseTimer = setTimeout(() => {
      this.pauseTimer = undefined;
      this.paused = false;
      if (this.sessions.size > 0) this.startChild();
    }, PAUSE_MS);
  }

  private armIdle(): void {
    if (this.idleTimer !== undefined || this.sessions.size > 0 || this.stopped) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.shutdown(undefined);
    }, IDLE_TIMEOUT_MS);
  }

  private disarmIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private shutdown(error: Error | undefined): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.startTimer);
    clearTimeout(this.pauseTimer);
    this.disarmIdle();
    const child = this.child;
    this.child = null;
    this.initResult = null;
    this.log.event(error === undefined ? 'stopped' : `stopped: ${error.message}`);
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      const session = this.sessions.get(call.sessionId);
      if (session !== undefined) this.fail(session, call.id, CALL_LOST, this.stoppedMessage());
    }
    this.pending.clear();
    this.progressOwners.clear();
    for (const queued of this.queue.splice(0)) {
      this.fail(queued.session, queued.request.id, CALL_LOST, `The shared MCP server "${this.name}" stopped before this call reached it.`);
    }
    for (const session of [...this.sessions.values()]) this.closeSession(session);
    this.log.close();
    child?.kill();
    if (error === undefined) this.finish?.resolve();
    else this.finish?.reject(error);
  }

  private broadcast(method: string): void {
    for (const session of this.sessions.values()) this.writeSession(session, { jsonrpc: '2.0', method });
  }

  private respond(session: Session, id: JsonRpcId, result: unknown): void {
    this.writeSession(session, { jsonrpc: '2.0', id, result });
  }

  private fail(session: Session, id: JsonRpcId | null, code: number, message: string): void {
    this.writeSession(session, { jsonrpc: '2.0', id, error: { code, message } });
  }

  private writeSession(session: Session, message: JsonObject): void {
    if (session.closed) return;
    session.streams.output.write(`${JSON.stringify(message)}\n`);
  }

  private writeChild(child: SharedChild, message: JsonObject): void {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private stoppedMessage(): string {
    return `The shared MCP server "${this.name}" stopped during this call. The call may have taken effect, so it was not repeated.`;
  }

  private keepsExitingMessage(): string {
    return `The shared MCP server "${this.name}" keeps exiting. See ${this.logPath}.`;
  }
}

/**
 * Splits a byte stream into lines of at most MAX_LINE_BYTES. A longer line is reported once through onOverflow and the rest
 * of it is discarded as it arrives, so an over-long line never accumulates in memory.
 */
function createLineReader(onLine: (line: string) => void, onOverflow: () => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  let size = 0;
  let discarding = false;
  return (chunk: Buffer): void => {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (!discarding) {
        if (size + (end - start) > MAX_LINE_BYTES) {
          parts = [];
          size = 0;
          discarding = true;
          onOverflow();
        } else if (end > start) {
          // A copy: a slice would keep the whole read buffer alive for as long as the line is pending.
          parts.push(Buffer.from(chunk.subarray(start, end)));
          size += end - start;
        }
      }
      if (newline === -1) return;
      if (!discarding && size > 0) onLine(Buffer.concat(parts, size).toString('utf8'));
      parts = [];
      size = 0;
      discarding = false;
      start = newline + 1;
    }
  };
}

/** Child stderr and lifecycle events. When a write would pass MAX_LOG_BYTES, the file starts again from empty. */
class BoundedLog {
  private readonly path: string;
  private fd: number | undefined;
  private size = 0;
  private closed = false;

  constructor(path: string) {
    this.path = path;
  }

  event(text: string): void {
    this.write(`${new Date().toISOString()} ${text}\n`);
  }

  write(data: string | Buffer): void {
    if (this.closed) return;
    try {
      let bytes = typeof data === 'string' ? Buffer.from(data) : data;
      if (bytes.length > MAX_LOG_BYTES) bytes = bytes.subarray(bytes.length - MAX_LOG_BYTES);
      const fd = this.open();
      if (this.size + bytes.length > MAX_LOG_BYTES) {
        ftruncateSync(fd, 0);
        this.size = 0;
      }
      writeSync(fd, bytes);
      this.size += bytes.length;
    } catch {
      // A log that cannot be written must not stop the server.
    }
  }

  close(): void {
    this.closed = true;
    if (this.fd === undefined) return;
    try {
      closeSync(this.fd);
    } catch {
      // Nothing to do: the descriptor is released either way.
    }
    this.fd = undefined;
  }

  private open(): number {
    if (this.fd !== undefined) return this.fd;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const fd = openSync(this.path, 'a', 0o600);
    fchmodSync(fd, 0o600);
    this.size = fstatSync(fd).size;
    this.fd = fd;
    return fd;
  }
}

/** The child's initialize result without the capabilities sessions must not use. */
function sharedInitResult(result: JsonObject): JsonObject {
  const capabilities: JsonObject = isObject(result.capabilities) ? { ...result.capabilities } : {};
  delete capabilities.logging;
  delete capabilities.tasks;
  delete capabilities.experimental;
  if (isObject(capabilities.resources)) {
    const resources = { ...capabilities.resources };
    delete resources.subscribe;
    capabilities.resources = resources;
  }
  return { ...result, capabilities };
}

function progressTokenOf(params: unknown): JsonRpcId | undefined {
  if (!isObject(params) || !isObject(params._meta)) return undefined;
  const token = params._meta.progressToken;
  return typeof token === 'string' || typeof token === 'number' ? token : undefined;
}

function errorObject(code: number, message: string): JsonObject {
  return { code, message };
}

function errorMessage(id: JsonRpcId | null, code: number, message: string): JsonObject {
  return { jsonrpc: '2.0', id, error: errorObject(code, message) };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number';
}

function idKey(id: JsonRpcId): string {
  return JSON.stringify(id);
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : 'an unknown error';
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
