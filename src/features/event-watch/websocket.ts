import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import type { SubscriptionConfig } from './config.js';
import type { WatchEmit } from './git.js';
import { subscriptionStateFile } from './paths.js';

const MAX_ADAPTER_OUTPUT_BYTES = 8 * 1024;
const ADAPTER_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/** Identical frames without an adapter id are reported once within this window. */
const FRAME_DEDUP_WINDOW_MS = 60_000;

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
  /** The event's own identity, when the adapter names one. */
  id?: string;
}

/** The adapter's object, or the reason it gave none. */
export type AdapterResult = { ok: true; output: AdapterOutput } | { ok: false; reason: string };

function parseAdapterOutput(text: string): AdapterOutput | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as { type?: unknown; payload?: unknown; id?: unknown };
    if (typeof record.type !== 'string' || !('payload' in record)) return null;
    return {
      type: record.type,
      payload: record.payload,
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Runs an adapter with the projection on stdin. Its environment is empty; the
 * program `node` means the running Node binary. Output over 8 KB, a timeout, a
 * failure (exit code or signal) or a malformed object gives a result with the reason.
 */
export function runAdapter(argv: readonly string[], input: unknown): Promise<AdapterResult> {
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
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, ADAPTER_TIMEOUT_MS);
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
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, reason: `could not start: ${error.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (overflow) {
        resolve({ ok: false, reason: `printed more than ${MAX_ADAPTER_OUTPUT_BYTES} bytes` });
        return;
      }
      if (timedOut) {
        resolve({ ok: false, reason: `did not finish within ${ADAPTER_TIMEOUT_MS / 1000} s` });
        return;
      }
      if (code !== 0) {
        resolve({ ok: false, reason: signal !== null ? `ended by ${signal}` : `exited with code ${code}` });
        return;
      }
      const output = parseAdapterOutput(Buffer.concat(chunks).toString('utf8'));
      resolve(output === null ? { ok: false, reason: 'printed no object with a type and a payload' } : { ok: true, output });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/** The recorded states; a missing or damaged file counts as empty, so the next write repairs it. */
function recordedStates(file: string): Record<string, SubscriptionState> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, SubscriptionState>) : {};
  } catch {
    return {};
  }
}

/**
 * Writes one subscription's state into the file that `status` reads. A failed write is logged and does not stop
 * the subscription: the file is for display only.
 */
function publishState(name: string, state: SubscriptionState, log: (line: string) => void): void {
  try {
    const file = subscriptionStateFile();
    const states = recordedStates(file);
    states[name] = state;
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteFileSync(file, `${JSON.stringify(states)}\n`);
  } catch (error) {
    log(`[event-watch] subscription ${name}: could not record its state: ${error instanceof Error ? error.message : String(error)}`);
  }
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
    publishState(config.name, 'unsupported', log);
    return { state: () => 'unsupported', close: () => undefined };
  }
  const url = deps.env[config.endpointEnv];
  if (url === undefined || url === '') {
    log(`[event-watch] subscription ${config.name}: ${config.endpointEnv} is not set`);
    publishState(config.name, 'missing-endpoint', log);
    return { state: () => 'missing-endpoint', close: () => undefined };
  }
  // Bound once here: the reconnect path is a function declaration, which does not keep these narrowings.
  const WebSocketImpl: WsCtor = ctor;
  const endpoint: string = url;

  let state: SubscriptionState = 'connecting';
  const setState = (next: SubscriptionState): void => {
    state = next;
    publishState(config.name, next, log);
  };
  let socket: WsLike | null = null;
  let timer: NodeJS.Timeout | null = null;
  let attempts = 0;
  let closed = false;
  /** Hash of each recent frame without an adapter id, with the time it was reported. */
  const recentFrames = new Map<string, number>();

  const report = (text: string, output: AdapterOutput): void => {
    let eventId: string;
    let frameKey: string | null = null;
    if (output.id !== undefined) {
      eventId = `ws:${config.name}:${output.id}`;
    } else {
      const now = Date.now();
      const hash = createHash('sha256').update(text).digest('hex');
      for (const [key, seen] of recentFrames) {
        if (now - seen >= FRAME_DEDUP_WINDOW_MS) recentFrames.delete(key);
      }
      if (recentFrames.has(hash)) return;
      recentFrames.set(hash, now);
      frameKey = hash;
      eventId = `ws:${config.name}:${hash}:${now}`;
    }
    void deps.emit({
      event: 'ws-event',
      eventId,
      projectName: config.name,
      detail: `${output.type}: ${JSON.stringify(output.payload)}`,
    })
      .then((outcome) => {
        // A frame that nothing delivered is forgotten, so the same frame inside the window is reported again.
        if (outcome === 'undelivered' && frameKey !== null) recentFrames.delete(frameKey);
      })
      .catch((error: unknown) => {
        log(`[event-watch] subscription ${config.name}: ${error instanceof Error ? error.message : String(error)}`);
      });
  };

  const handleFrame = (text: string): void => {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!passesFilter(frame, config.filter)) return;
    runAdapter(config.adapter, projectFrame(frame, config.projection))
      .then((result) => {
        if (!result.ok) {
          log(`[event-watch] subscription ${config.name}: adapter ${result.reason}; the frame gives no event`);
          return;
        }
        report(text, result.output);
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
    setState('connecting');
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
      setState('open');
      attempts = 0;
    };
    ws.onmessage = (event) => {
      handleFrame(typeof event.data === 'string' ? event.data : String(event.data));
    };
    ws.onerror = () => undefined;
    ws.onclose = () => {
      socket = null;
      if (closed) {
        setState('closed');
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
      setState('closed');
    },
  };
}
