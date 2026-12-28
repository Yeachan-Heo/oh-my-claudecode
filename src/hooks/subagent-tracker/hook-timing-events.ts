/**
 * Hook timing rows as replay events
 *
 * scripts/run.cjs appends one row per hook run to hook-timing.jsonl in the Jev log
 * directory. Rows are written with OMC_HOOK_TIMING=1 or OMC_TRACE_EVENTS=1; only the second
 * adds session, owner and exit code. A row without a session of its own is attributed to a
 * session through its owner, so a row with neither is never read here.
 */

import { closeSync, fstatSync, openSync, readSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { ReplayEvent } from './session-replay.js';

const HOOK_TIMING_FILE = 'hook-timing.jsonl';
const MAX_READ_BYTES = 5 * 1024 * 1024;

interface HookTimingRow {
  /** Epoch ms of the row's ts */
  ts: number;
  hook: string;
  ms: number;
  session?: string;
  owner?: string;
  code?: number;
}

function hookTimingPath(): string {
  const dir = process.env.OMC_JEV_LOG_DIR || join(homedir(), '.omc', 'state', 'jev');
  return join(dir, HOOK_TIMING_FILE);
}

/**
 * The last MAX_READ_BYTES of the file, without a partial first line. Undefined when there is no readable file.
 */
function readTail(file: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - MAX_READ_BYTES);
    const buf = Buffer.alloc(size - start);
    const bytes = readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf-8', 0, bytes);
    if (start === 0) return text;
    const newline = text.indexOf('\n');
    return newline === -1 ? '' : text.slice(newline + 1);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function parseRow(line: string): HookTimingRow | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.ts !== 'string' || typeof row.hook !== 'string') return undefined;
  if (typeof row.ms !== 'number' || !Number.isFinite(row.ms)) return undefined;
  const ts = Date.parse(row.ts);
  if (Number.isNaN(ts)) return undefined;
  return {
    ts,
    hook: row.hook,
    ms: row.ms,
    session: typeof row.session === 'string' ? row.session : undefined,
    owner: typeof row.owner === 'string' || typeof row.owner === 'number' ? String(row.owner) : undefined,
    code: typeof row.code === 'number' ? row.code : undefined,
  };
}

/**
 * Session of each row. A row with a session keeps it. A row with only an owner takes the session
 * of the nearest earlier row with that owner, else of the nearest later one. Other rows have none.
 */
function resolveSessions(rows: HookTimingRow[]): Array<string | undefined> {
  const sessions: Array<string | undefined> = rows.map(row => row.session);

  const previous = new Map<string, string>();
  rows.forEach((row, i) => {
    if (row.owner === undefined) return;
    if (row.session !== undefined) {
      previous.set(row.owner, row.session);
    } else {
      sessions[i] = previous.get(row.owner);
    }
  });

  const next = new Map<string, string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.owner === undefined) continue;
    if (row.session !== undefined) {
      next.set(row.owner, row.session);
    } else if (sessions[i] === undefined) {
      sessions[i] = next.get(row.owner);
    }
  }

  return sessions;
}

/**
 * Hook runs of one session as `hook_result` replay events.
 *
 * `t` counts seconds from `epochMs` (the session's epoch) or, without it, from the session's first run.
 * `success` is true for exit codes 0 and 2 (2 is a legal block) and false for any other code; it is
 * absent for rows without a code.
 */
export function readHookTimingEvents(sessionId: string, epochMs?: number): ReplayEvent[] {
  const text = readTail(hookTimingPath());
  if (text === undefined) return [];

  const rows: HookTimingRow[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseRow(line);
    if (row) rows.push(row);
  }

  const sessions = resolveSessions(rows);
  const own = rows.filter((_, i) => sessions[i] === sessionId);
  if (own.length === 0) return [];

  const base = epochMs ?? own[0].ts;
  return own.map(row => ({
    t: Math.max(0, Math.round((row.ts - base) / 100) / 10),
    agent: 'system',
    event: 'hook_result',
    hook: row.hook,
    duration_ms: row.ms,
    ...(row.code === undefined ? {} : { success: row.code === 0 || row.code === 2 }),
  }));
}
