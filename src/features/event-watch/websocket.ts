import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { SubscriptionConfig } from './config.js';
import type { WatchEmit } from './git.js';

const MAX_ADAPTER_OUTPUT_BYTES = 8 * 1024;
const ADAPTER_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;

export type SubscriptionState = 'connecting' | 'open' | 'closed' | 'unsupported' | 'missing-endpoint';

/** The part of the WebSocket API the subscriptions use. */
export interface WsLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(): void;
}

export type WsCtor = new (url: string) => WsLike;

export interface SubscriptionDeps {
  /** Source of the endpoint URL named by `endpointEnv`. */
  env: NodeJS.ProcessEnv;
  emit: WatchEmit;
  /** Constructor to use. Undefined means the global WebSocket; null means the runtime has none. */
  WebSocketCtor?: WsCtor | null;
  log?: (line: string) => void;
}

export interface WsSubscription {
  state(): SubscriptionState;
  close(): void;
}

/** The value at a JSON pointer (RFC 6901), or undefined when the path does not exist. */
export function pointerGet(value: unknown, pointer: string): unknown {
  let current: unknown = value;
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, key)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** The values at the projection pointers, keyed by pointer. Missing pointers are left out. */
export function projectFrame(frame: unknown, projection: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pointer of projection) {
    const value = pointerGet(frame, pointer);
    if (value !== undefined) out[pointer] = value;
  }
  return out;
}

export function passesFilter(frame: unknown, filter: SubscriptionConfig['filter']): boolean {
  return JSON.stringify(pointerGet(frame, filter.pointer)) === JSON.stringify(filter.value);
}

export interface AdapterOutput {
  type: string;
  payload: unknown;
}

function parseAdapterOutput(text: string): AdapterOutput | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as { type?: unknown; payload?: unknown };
    return typeof record.type === 'string' && 'payload' in record ? { type: record.type, payload: record.payload } : null;
  } catch {
    return null;
  }
}

/**
 * Runs an adapter with the projection on stdin. Its environment is empty; the
 * program `node` means the running Node binary. Output over 8 KB, a timeout, a
 * failure or a malformed object gives null.
 */
export function runAdapter(argv: readonly string[], input: unknown): Promise<AdapterOutput | null> {
  return new Promise((resolve) => {
    const [program = '', ...args] = argv;
    const child = spawn(program === 'node' ? process.execPath : program, args, {
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), ADAPTER_TIMEOUT_MS);
    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ADAPTER_OUTPUT_BYTES) {
        overflow = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // A non-zero exit (or a signal, code null) means the adapter failed, even when it printed a valid object.
      resolve(overflow || code !== 0 ? null : parseAdapterOutput(Buffer.concat(chunks).toString('utf8')));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * Keeps one websocket subscription open. Each frame that passes the filter goes
 * through the adapter; its object becomes a ws-event. A dropped connection is
 * retried with a delay that doubles up to one minute.
 */
export function startSubscription(config: SubscriptionConfig, deps: SubscriptionDeps): WsSubscription {
  const ctor = deps.WebSocketCtor === undefined
    ? (globalThis as { WebSocket?: WsCtor }).WebSocket ?? null
    : deps.WebSocketCtor;
  const log = deps.log ?? ((line: string) => console.error(line));
  if (ctor === null) {
    log(`[event-watch] subscription ${config.name}: this runtime has no global WebSocket (Node 22 or later); it stays unsupported`);
    return { state: () => 'unsupported', close: () => undefined };
  }
  const url = deps.env[config.endpointEnv];
  if (url === undefined || url === '') {
    log(`[event-watch] subscription ${config.name}: ${config.endpointEnv} is not set`);
    return { state: () => 'missing-endpoint', close: () => undefined };
  }
  // Bound once here: the reconnect path is a function declaration, which does not keep these narrowings.
  const WebSocketImpl: WsCtor = ctor;
  const endpoint: string = url;

  let state: SubscriptionState = 'connecting';
  let socket: WsLike | null = null;
  let timer: NodeJS.Timeout | null = null;
  let attempts = 0;
  let closed = false;

  const handleFrame = (text: string): void => {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!passesFilter(frame, config.filter)) return;
    runAdapter(config.adapter, projectFrame(frame, config.projection))
      .then(async (output) => {
        if (output === null) return;
        await deps.emit({
          event: 'ws-event',
          eventId: `ws:${config.name}:${createHash('sha256').update(text).digest('hex')}`,
          projectName: config.name,
          detail: `${output.type}: ${JSON.stringify(output.payload)}`,
        });
      })
      .catch((error: unknown) => {
        log(`[event-watch] subscription ${config.name}: ${error instanceof Error ? error.message : String(error)}`);
      });
  };

  const scheduleReconnect = (): void => {
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempts, RECONNECT_MAX_MS);
    attempts += 1;
    timer = setTimeout(connect, delay);
    timer.unref();
  };

  function connect(): void {
    timer = null;
    if (closed) return;
    state = 'connecting';
    let ws: WsLike;
    try {
      ws = new WebSocketImpl(endpoint);
    } catch {
      log(`[event-watch] subscription ${config.name}: the endpoint could not be opened`);
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      state = 'open';
      attempts = 0;
    };
    ws.onmessage = (event) => {
      handleFrame(typeof event.data === 'string' ? event.data : String(event.data));
    };
    ws.onerror = () => undefined;
    ws.onclose = () => {
      socket = null;
      if (closed) {
        state = 'closed';
        return;
      }
      scheduleReconnect();
    };
  }

  connect();
  return {
    state: () => state,
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      socket?.close();
      state = 'closed';
    },
  };
}
