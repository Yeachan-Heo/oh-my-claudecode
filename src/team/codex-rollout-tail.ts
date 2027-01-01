import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

/** The end of a Codex rollout: the turn it is in, read from the newest part of the file. */
export interface CodexRolloutTail {
  turnId: string | null;
  /** Last valid turn event; null when the part that was read has none. */
  state: 'running' | 'completed' | 'failed' | 'aborted' | null;
  /** codex_error_info of a failed turn. */
  error: string | null;
  abortReason: string | null;
  /** Time of the event that set `state`. */
  at: string | null;
  /** Separate `error` event since the last turn start. It does not change `state`. */
  errorEvent: { code: string; at: string | null } | null;
  /** Last valid timestamp of any record. */
  lastAt: string | null;
  mtime: string;
  /** The file is larger than the 1 MiB that was read. */
  truncated: boolean;
  /** Rate-limit windows of the last `token_count` whose limit is the Codex one; `resetsAt` is epoch ms. */
  windows: Array<{ usedPercent: number; resetsAt: number | null }>;
}

/** The newest part of a rollout that is read; a longer rollout is read from its last bytes. */
const ROLLOUT_WINDOW_BYTES = 1024 * 1024;
const ROLLOUT_FILE = /^rollout-.*\.jsonl$/;
/** A reason or error code as the provider names it: a lowercase snake-case word. */
const CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** The turn-level state a single event sets. */
interface TurnEvent {
  state: NonNullable<CodexRolloutTail['state']>;
  turnId: string | null;
  at: string | null;
  error: string | null;
  abortReason: string | null;
}

/**
 * The end of a Codex rollout, from its newest 1 MiB. Never throws, never writes: a missing file, a path that is not an
 * absolute `rollout-*.jsonl` regular file, or a read error is null.
 */
export function readCodexRolloutTail(path: string): CodexRolloutTail | null {
  if (!isAbsolute(path) || !ROLLOUT_FILE.test(basename(path))) return null;
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return null;
    fd = openSync(path, 'r');
    const info = fstatSync(fd);
    if (!info.isFile()) return null;
    const windowStart = Math.max(0, info.size - ROLLOUT_WINDOW_BYTES);
    // The byte before the window tells whether the window's first line starts a line; that line is dropped unless it is whole.
    const from = windowStart > 0 ? windowStart - 1 : 0;
    const buffer = Buffer.alloc(info.size - from);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, from);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (windowStart > 0) lines.shift();
    return tailOf(lines, windowStart > 0, info.mtime);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function tailOf(lines: string[], truncated: boolean, mtime: Date): CodexRolloutTail {
  let lastAt: string | null = null;
  let event: TurnEvent | null = null;
  let errorEvent: CodexRolloutTail['errorEvent'] = null;
  let windows: CodexRolloutTail['windows'] = [];
  // The turn id of the last turn start: the end of another turn does not end this one.
  let startedTurnId: string | undefined;
  for (const line of lines) {
    const record = parseLine(line);
    if (record === undefined) continue;
    const at = validTimestamp(record.timestamp) ?? null;
    lastAt = at ?? lastAt;
    if (record.type !== 'event_msg' || !isRecord(record.payload)) continue;
    const payload = record.payload;
    const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : undefined;
    if (payload.type === 'token_count') {
      windows = windowsOf(payload.rate_limits) ?? windows;
      continue;
    }
    if (payload.type === 'error') {
      const code = codeOf(payload.codex_error_info);
      if (code !== null) errorEvent = { code, at };
      continue;
    }
    if (payload.type === 'task_started' || payload.type === 'turn_started') {
      startedTurnId = turnId;
      event = { state: 'running', turnId: turnId ?? null, at, error: null, abortReason: null };
      errorEvent = null;
      continue;
    }
    const end = endOf(payload);
    const otherTurn = turnId !== undefined && startedTurnId !== undefined && startedTurnId !== turnId;
    if (end === undefined || otherTurn) continue;
    event = { ...end, turnId: turnId ?? null, at };
  }
  return {
    turnId: event?.turnId ?? null,
    state: event?.state ?? null,
    error: event?.error ?? null,
    abortReason: event?.abortReason ?? null,
    at: event?.at ?? null,
    errorEvent,
    lastAt,
    mtime: mtime.toISOString(),
    truncated,
    windows,
  };
}

/** How a record ends a turn, or undefined when it does not end one. */
function endOf(payload: Record<string, unknown>): Pick<TurnEvent, 'state' | 'error' | 'abortReason'> | undefined {
  if (payload.type === 'turn_aborted') {
    return { state: 'aborted', error: null, abortReason: typeof payload.reason === 'string' ? payload.reason : null };
  }
  if (payload.type !== 'task_complete' && payload.type !== 'turn_complete') return undefined;
  if (payload.error === undefined || payload.error === null) return { state: 'completed', error: null, abortReason: null };
  const info = isRecord(payload.error) ? payload.error.codex_error_info : undefined;
  return { state: 'failed', error: codeOf(info), abortReason: null };
}

/** The rate-limit windows of a `rate_limits` record, when its limit is the Codex one; undefined otherwise. */
function windowsOf(rateLimits: unknown): CodexRolloutTail['windows'] | undefined {
  if (!isRecord(rateLimits)) return undefined;
  if (rateLimits.limit_id !== undefined && rateLimits.limit_id !== null && rateLimits.limit_id !== 'codex') return undefined;
  const windows: CodexRolloutTail['windows'] = [];
  for (const window of [rateLimits.primary, rateLimits.secondary]) {
    if (!isRecord(window) || typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent)) continue;
    const resetsAt = typeof window.resets_at === 'number' && Number.isFinite(window.resets_at) ? window.resets_at * 1000 : null;
    windows.push({ usedPercent: window.used_percent, resetsAt });
  }
  return windows;
}

/** The error code of codex_error_info: the text itself, or the first key of an object; null when it is neither. */
function codeOf(info: unknown): string | null {
  const name = typeof info === 'string' ? info : isRecord(info) ? Object.keys(info)[0] : undefined;
  return name !== undefined && CODE_PATTERN.test(name) ? name : null;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function validTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
