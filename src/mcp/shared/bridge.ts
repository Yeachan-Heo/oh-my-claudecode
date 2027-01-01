/**
 * The stdio side of a shared MCP server. It relays one client's JSON-RPC lines to the shared process and back, answers
 * what the shared process must not answer for it, and reconnects when the socket breaks.
 */
import type { Duplex, Readable, Writable } from 'node:stream';
import { SharedMcpError, WINDOWS_UNSUPPORTED_MESSAGE } from './host.js';

type JsonRpcId = string | number;
type JsonObject = Record<string, unknown>;
type Timer = ReturnType<typeof setTimeout>;

const PARSE_ERROR = -32700;
const METHOD_NOT_FOUND = -32601;
const SERVER_ERROR = -32000;
/** A request was written to a connection that broke before it answered. */
const CALL_LOST = -32001;

/** Methods that change nothing on the server, so a broken connection may repeat them once. */
const REPEATABLE_METHODS = new Set(['tools/list', 'resources/list', 'resources/templates/list', 'prompts/list', 'ping']);

/** The id of the initialize that the bridge sends itself to a shared process that has not seen this client. */
const REPLAY_ID = 'omc-shared:replay-initialize';

const DEFAULT_INITIALIZE_TIMEOUT_MS = 25_000;
/** Claude Code waits MCP_TIMEOUT for a server; the bridge answers this much sooner, so the client gets the message. */
const INITIALIZE_TIMEOUT_MARGIN_MS = 5_000;
const MIN_INITIALIZE_TIMEOUT_MS = 1_000;
/** The wait after each failed attempt to connect: 1, 2, 4 and 8 seconds, then every 15 seconds. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
const RECONNECT_INTERVAL_MS = 15_000;
/** The longest a client request waits for its answer. The shared process ends a call after 30 minutes; this is a margin above it. */
const REQUEST_DEADLINE_MS = 31 * 60_000;

export interface BridgeOptions {
  /** The server's name, as the config names it. Every message to the client carries it. */
  name: string;
  /** The client's stdin. */
  input: Readable;
  /** The client's stdout. */
  output: Writable;
  /**
   * Opens a handshaken connection to the shared process, starting the process when none runs. It calls onStart only just
   * before it starts a process, so the bridge says "still starting" only when a start is under way.
   */
  open: (onStart: () => void) => Promise<Duplex>;
  /** The environment whose MCP_TIMEOUT sets how long an initialize may take. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

/** A client request that the bridge has not answered yet. */
interface Pending {
  id: JsonRpcId;
  key: string;
  method: string;
  raw: string;
  /** The bridge's own request, replayed on a new process. Its response goes nowhere. */
  internal: boolean;
  /** The client already got an error for this request, so a late response is dropped. */
  answered: boolean;
  /** A broken connection already repeated this request. */
  retried: boolean;
  timer?: Timer;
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

function parseObject(line: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function errorReply(id: JsonRpcId | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

function pending(id: JsonRpcId, method: string, raw: string, internal: boolean): Pending {
  return { id, key: idKey(id), method, raw, internal, answered: false, retried: false };
}

/** Splits a byte stream into lines. Each line is handed over without its newline. */
function splitLines(onLine: (line: string) => void): (chunk: Buffer) => void {
  let rest: Buffer = Buffer.alloc(0);
  return (chunk) => {
    const data = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    let start = 0;
    for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
      onLine(data.toString('utf8', start, end));
      start = end + 1;
    }
    rest = data.subarray(start);
  };
}

/** The initialize timeout: MCP_TIMEOUT less the margin, or 25 seconds when MCP_TIMEOUT is not set. */
function initializeTimeoutOf(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.MCP_TIMEOUT);
  if (env.MCP_TIMEOUT === undefined || !Number.isFinite(configured) || configured <= 0) {
    return DEFAULT_INITIALIZE_TIMEOUT_MS;
  }
  return Math.max(configured - INITIALIZE_TIMEOUT_MARGIN_MS, MIN_INITIALIZE_TIMEOUT_MS);
}

/** The wait before the retry that follows `index + 1` failed attempts: RECONNECT_DELAYS_MS, then RECONNECT_INTERVAL_MS. */
function reconnectDelayOf(index: number): number {
  return index < RECONNECT_DELAYS_MS.length ? RECONNECT_DELAYS_MS[index] : RECONNECT_INTERVAL_MS;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Bridge {
  private socket: Duplex | null = null;
  /** The client's requests not yet written to the socket, in order. */
  private queue: Pending[] = [];
  /** The requests written to the current socket and waiting for their response, by key. */
  private inFlight = new Map<string, Pending>();
  /** True while the client's initialize is replayed on a new process; the client's requests wait for it. */
  private replaying = false;
  /** The client's initialize request, once the shared process answered it successfully. */
  private initialized: JsonObject | null = null;
  /** The client's notifications/initialized line. It is sent again after a replay. */
  private initializedNotification: string | null = null;
  /** True from the moment open starts a shared process until open settles. */
  private starting = false;
  /** The message of the last failed connection attempt or refusal, for the client when the first connection is never made. */
  private lastCause: string | null = null;
  /** True when the current connection was refused: the shared process answered it with an error that has no request id. */
  private refused = false;
  /** Refused connections in a row. Each reconnect after a refusal waits by RECONNECT_DELAYS_MS. */
  private refusals = 0;
  private closed = false;
  private readonly initializeTimeoutMs: number;
  private readonly onStart = (): void => {
    this.starting = true;
  };

  constructor(
    private readonly options: BridgeOptions,
    private readonly settle: (error?: SharedMcpError) => void,
  ) {
    this.initializeTimeoutMs = initializeTimeoutOf(options.env ?? process.env);
  }

  start(): void {
    this.options.input.on('data', splitLines((line) => this.onClientLine(line)));
    this.options.input.once('end', () => this.end());
    this.options.input.once('error', () => this.end());
    void this.connectLoop();
  }

  /** The client closed its stdin. The bridge stops; the shared process keeps running for its other sessions. */
  private end(): void {
    if (this.closed) return;
    this.closed = true;
    this.dropPending();
    const socket = this.socket;
    // Cleared first: the close of the socket then finds nothing to answer.
    this.socket = null;
    socket?.destroy();
    this.settle();
  }

  /** The shared process cannot be used at all. Pending requests get the reason, then the bridge stops. */
  private fail(error: SharedMcpError): void {
    if (this.closed) return;
    this.closed = true;
    for (const item of [...this.queue, ...this.inFlight.values()]) {
      if (!item.internal && !item.answered) this.write(errorReply(item.id, SERVER_ERROR, error.message));
    }
    this.dropPending();
    this.settle(error);
  }

  /** Stops the timers and forgets every pending request. Nothing is answered here; the callers answer first. */
  private dropPending(): void {
    for (const item of [...this.queue, ...this.inFlight.values()]) clearTimeout(item.timer);
    this.queue = [];
    this.inFlight.clear();
  }

  /**
   * Opens a connection, retrying until one succeeds or the bridge stops. After `failures` failures in a row, the attempt
   * waits by reconnectDelayOf. A permanent refusal ends the bridge; a retryable failure is retried, and a first connection
   * is bounded by the initialize deadline.
   */
  private async connectLoop(failures = 0): Promise<void> {
    for (let attempt = failures; !this.closed; attempt += 1) {
      if (attempt > 0) await delay(reconnectDelayOf(attempt - 1));
      if (this.closed) return;
      try {
        const socket = await this.options.open(this.onStart);
        this.starting = false;
        if (this.closed) {
          socket.destroy();
          return;
        }
        this.attach(socket);
        return;
      } catch (error) {
        this.starting = false;
        if (error instanceof SharedMcpError) {
          this.fail(error);
          return;
        }
        this.lastCause = error instanceof Error ? error.message : String(error);
      }
    }
  }

  private attach(socket: Duplex): void {
    this.socket = socket;
    socket.on('data', splitLines((line) => this.onDaemonLine(line)));
    socket.on('error', () => undefined);
    socket.once('close', () => this.detach(socket));
    if (this.initialized) {
      // A new shared process knows nothing of this client's session; repeat its initialize before anything else.
      this.replaying = true;
      const replay = pending(REPLAY_ID, 'initialize', JSON.stringify({ ...this.initialized, id: REPLAY_ID }), true);
      // A replay that never answers breaks the connection, so the client's requests are not left waiting behind it.
      replay.timer = setTimeout(() => socket.destroy(), this.initializeTimeoutMs);
      this.send(socket, replay);
    }
    this.pump();
  }

  /** The connection broke. Repeatable requests and the first initialize go back to the queue once; the others get an error, since they may have taken effect. */
  private detach(socket: Duplex): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.replaying = false;
    // A refused connection counts as a failed attempt, so its reconnect waits; a connection that broke reconnects at once.
    this.refusals = this.refused ? this.refusals + 1 : 0;
    this.refused = false;
    const repeat: Pending[] = [];
    for (const item of this.inFlight.values()) {
      // A repeated request keeps its deadline: it was made when the client sent it, not when it is repeated.
      if (item.internal || item.answered) {
        clearTimeout(item.timer);
        continue;
      }
      const repeatable =
        REPEATABLE_METHODS.has(item.method) || (item.method === 'initialize' && this.initialized === null);
      if (repeatable && !item.retried) {
        item.retried = true;
        repeat.push(item);
      } else {
        clearTimeout(item.timer);
        item.answered = true;
        this.write(
          errorReply(
            item.id,
            CALL_LOST,
            `The shared MCP server "${this.options.name}" stopped during this call. The call may have taken effect, so it was not repeated.`,
          ),
        );
      }
    }
    this.inFlight.clear();
    this.queue.unshift(...repeat);
    if (!this.closed) void this.connectLoop(this.refusals);
  }

  private send(socket: Duplex, item: Pending): void {
    this.inFlight.set(item.key, item);
    socket.write(`${item.raw}\n`);
  }

  /** Writes the queued requests while the connection is up and no replay is running. */
  private pump(): void {
    const socket = this.socket;
    while (socket && !this.replaying) {
      const item = this.queue.shift();
      if (!item) return;
      this.send(socket, item);
    }
  }

  private forward(line: string): void {
    if (this.socket && !this.replaying) this.socket.write(`${line}\n`);
  }

  private write(line: string): void {
    this.options.output.write(`${line}\n`);
  }

  private onClientLine(line: string): void {
    if (line.trim() === '') return;
    const message = parseObject(line);
    if (message === null) {
      this.write(errorReply(null, PARSE_ERROR, 'Parse error'));
      return;
    }
    if (typeof message.method !== 'string') {
      // A response to a request of the shared process goes through as it is.
      this.forward(line);
      return;
    }
    if (isId(message.id)) this.onClientRequest(message.id, message.method, line);
    else this.onClientNotification(message.method, message, line);
  }

  private onClientRequest(id: JsonRpcId, method: string, line: string): void {
    if (method === 'server/discover') {
      // The question never reaches the shared process, so the session falls back to the older negotiation.
      this.write(errorReply(id, METHOD_NOT_FOUND, 'Method not found'));
      return;
    }
    const item = pending(id, method, line, false);
    const firstInitialize = method === 'initialize' && this.initialized === null;
    item.timer = setTimeout(
      () => this.onRequestTimeout(item),
      firstInitialize ? this.initializeTimeoutMs : REQUEST_DEADLINE_MS,
    );
    this.queue.push(item);
    this.pump();
  }

  /** A request got no answer in time. The first initialize ends the bridge; any other request gets an error. */
  private onRequestTimeout(item: Pending): void {
    item.timer = undefined;
    if (item.method === 'initialize' && this.initialized === null) {
      this.onInitializeTimeout();
      return;
    }
    const sent = this.inFlight.get(item.key) === item;
    if (!sent) this.queue = this.queue.filter((queued) => queued !== item);
    // A sent request stays in flight, answered, so that a late response from the shared process is dropped.
    item.answered = true;
    this.write(
      errorReply(
        item.id,
        SERVER_ERROR,
        sent
          ? `The shared MCP server "${this.options.name}" did not answer in time. The call may have taken effect.`
          : `The shared MCP server "${this.options.name}" could not be reached in time, so the request was not sent.`,
      ),
    );
  }

  /**
   * The first initialize got no answer in time. The client is told why, and the bridge stops. "Still starting" is said
   * only when a start is under way: this bridge is starting a process, or the shared process accepted the connection
   * and its server has not answered yet.
   */
  private onInitializeTimeout(): void {
    const name = this.options.name;
    // A connection that was refused is not one the shared server accepted.
    const starting = (this.socket !== null && !this.refused) || this.starting;
    this.fail(
      new SharedMcpError(
        starting
          ? `The shared MCP server "${name}" is still starting. Reconnect it from /mcp in a moment.`
          : `The shared MCP server "${name}" cannot be reached: ${this.lastCause ?? 'no connection was made'}.`,
      ),
    );
  }

  private onClientNotification(method: string, message: JsonObject, line: string): void {
    if (method === 'notifications/cancelled') {
      const requestId = isObject(message.params) ? message.params.requestId : undefined;
      const key = isId(requestId) ? idKey(requestId) : null;
      const queued = key === null ? undefined : this.queue.find((item) => item.key === key);
      if (queued) {
        // Never written, so the shared process has nothing to cancel and the request gets no answer.
        clearTimeout(queued.timer);
        this.queue = this.queue.filter((item) => item !== queued);
        return;
      }
      if (key !== null) {
        const sent = this.inFlight.get(key);
        // Written and cancelled: the request is released here, so no timeout fires for it, a broken connection does not
        // answer it, and a late response is dropped. The notification still goes to the shared process below.
        if (sent && !sent.internal) {
          clearTimeout(sent.timer);
          this.inFlight.delete(key);
        }
      }
    }
    if (method === 'notifications/initialized') this.initializedNotification = line;
    this.forward(line);
  }

  /** A line from the shared process: a notification or request goes to the client; a response goes to the request it answers. */
  private onDaemonLine(line: string): void {
    const message = parseObject(line);
    if (message === null) return;
    if (typeof message.method !== 'string' && !isId(message.id) && isObject(message.error)) {
      // An error without an id refuses this connection, for example when the shared process has too many sessions. The client
      // has no request to answer with it, so the reason waits in lastCause and the connection is retried after a delay.
      this.refused = true;
      this.lastCause = typeof message.error.message === 'string' ? message.error.message : 'the connection was refused';
      return;
    }
    if (typeof message.method === 'string' || !isId(message.id)) {
      this.write(line);
      return;
    }
    const key = idKey(message.id);
    const item = this.inFlight.get(key);
    // No entry: the bridge no longer waits for this response, for example after a cancellation.
    if (!item) return;
    this.inFlight.delete(key);
    clearTimeout(item.timer);
    if (item.internal) {
      this.replaying = false;
      if (this.initializedNotification !== null) this.forward(this.initializedNotification);
      this.pump();
      return;
    }
    if (item.method === 'initialize' && 'result' in message) {
      this.initialized = parseObject(item.raw);
    }
    if (!item.answered) this.write(line);
  }
}

/**
 * Relays one client's stdio session to the shared process until the client closes stdin, then resolves.
 * Rejects with a SharedMcpError when the shared process cannot be used at all, or when the first connection is not made
 * before the initialize deadline. Pending requests are answered first. A start this bridge still waits on is not
 * cancelled here, so the caller must exit the process when this rejects.
 */
export function connect(options: BridgeOptions): Promise<void> {
  if (process.platform === 'win32') return Promise.reject(new SharedMcpError(WINDOWS_UNSUPPORTED_MESSAGE));
  return new Promise<void>((resolve, reject) => {
    new Bridge(options, (error) => (error ? reject(error) : resolve())).start();
  });
}
