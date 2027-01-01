import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { createInterface } from 'readline';

/** The tokens of one usage row, named as the usage ledger names them. Text of the conversation is never kept. */
export interface UsageEvent {
  /** Identifies the row across files: a copy of a transcript gives the same key for the same usage. */
  key: string;
  /** The time the transcript wrote, as written; null when it has no readable time. */
  ts: string | null;
  /** The working directory of the session; null when the transcript does not name one. */
  cwd: string | null;
  agent: 'claude' | 'codex';
  model: string | null;
  input: number;
  output: number;
  cacheCreation: number;
  cacheCreation5m: number;
  cacheRead: number;
}

const TOKEN_FIELDS = [
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens',
] as const;

type Tokens = Record<(typeof TOKEN_FIELDS)[number], number>;

const EMPTY: Tokens = Object.fromEntries(TOKEN_FIELDS.map((field) => [field, 0])) as Tokens;

interface Walk {
  cwd: string | null;
  model: string | null;
  turnId: string | null;
  // total_token_usage at the last event that moved the running total; null before the first one.
  base: Tokens | null;
}

/**
 * The usage rows of one Codex rollout file, in file order. Lines that are not JSON objects are skipped.
 * `session_meta` gives the working directory; `turn_context` gives the working directory, model and turn id.
 * Each `token_count` event adds the increment of its running total (see incrementOf). Throws the file system error
 * when the file cannot be read (ENOENT for a missing file).
 */
export async function readCodexUsage(file: string): Promise<UsageEvent[]> {
  await stat(file);
  const walk: Walk = { cwd: null, model: null, turnId: null, base: null };
  const events: UsageEvent[] = [];
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const raw of lines) {
    const record = recordOf(raw);
    if (record) visit(record, walk, events);
  }
  return events;
}

function visit(record: Record<string, unknown>, walk: Walk, events: UsageEvent[]): void {
  const type = record.type;
  const payload = isRecord(record.payload) ? record.payload : null;
  if (!payload) return;
  if (type === 'session_meta') {
    if (typeof payload.cwd === 'string') walk.cwd = payload.cwd;
  } else if (type === 'turn_context') {
    if (typeof payload.cwd === 'string') walk.cwd = payload.cwd;
    if (typeof payload.model === 'string') walk.model = payload.model;
    if (typeof payload.turn_id === 'string') walk.turnId = payload.turn_id;
  } else if (type === 'event_msg' && payload.type === 'token_count') {
    const event = tokenCountOf(record.timestamp, payload.info, walk);
    if (event) events.push(event);
  }
}

// The usage row of one token_count event, or null when the event has no info or adds no tokens.
function tokenCountOf(timestamp: unknown, info: unknown, walk: Walk): UsageEvent | null {
  if (!isRecord(info)) return null;
  const total = tokensOf(info.total_token_usage);
  if (!total) return null;
  const last = tokensOf(info.last_token_usage);
  const increment = incrementOf(walk, total, last);
  if (!increment) return null;
  const cacheRead = Math.min(increment.cached_input_tokens, increment.input_tokens);
  const cacheCreation = Math.min(increment.cache_write_input_tokens, increment.input_tokens - cacheRead);
  const event: UsageEvent = {
    key: `codex:${walk.turnId ?? (typeof timestamp === 'string' ? timestamp : '')}:${ioSum(total)}:${last ? ioSum(last) : ''}`,
    ts: readableTime(timestamp),
    cwd: walk.cwd,
    agent: 'codex',
    model: walk.model,
    input: increment.input_tokens - cacheRead - cacheCreation,
    output: increment.output_tokens,
    cacheCreation,
    // Codex does not split cache writes by time to live.
    cacheCreation5m: 0,
    cacheRead,
  };
  return event.input + event.output + event.cacheCreation + event.cacheRead > 0 ? event : null;
}

// The tokens one event adds to the running total, or null when it adds none, and moves the base of the running total:
// - a total equal to the base is a repeated event and adds nothing;
// - a sum below the base that comes with `last` is an older event written again when the drop is at most 2% or when
//   `sum + 2 * last` still reaches the base: it adds nothing and keeps the base. A larger drop is a total rewritten after
//   compaction: it adds `last` and becomes the base;
// - otherwise it adds `last`; without `last` it adds the positive difference of the sums, and a fall only resets the base.
function incrementOf(walk: Walk, total: Tokens, last: Tokens | null): Tokens | null {
  if (walk.base && sameTokens(total, walk.base)) return null;
  const before = walk.base ?? EMPTY;
  const sum = ioSum(total);
  const previous = ioSum(before);
  if (sum < previous && last) {
    const replay = sum * 100 >= previous * 98 || sum + 2 * ioSum(last) >= previous;
    if (replay) return null;
    walk.base = total;
    return last;
  }
  walk.base = total;
  if (last) return last;
  return sum > previous ? differenceOf(total, before) : null;
}

function sameTokens(a: Tokens, b: Tokens): boolean {
  return TOKEN_FIELDS.every((field) => a[field] === b[field]);
}

function differenceOf(total: Tokens, before: Tokens): Tokens {
  return Object.fromEntries(TOKEN_FIELDS.map((field) => [field, Math.max(0, total[field] - before[field])])) as Tokens;
}

// The sum that orders the running total: input and output (reasoning is already part of output).
function ioSum(tokens: Tokens): number {
  return tokens.input_tokens + tokens.output_tokens;
}

function tokensOf(value: unknown): Tokens | null {
  if (!isRecord(value)) return null;
  return Object.fromEntries(TOKEN_FIELDS.map((field) => [field, countOf(value[field])])) as Tokens;
}

function recordOf(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return isRecord(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A token count as the transcript wrote it: a finite non-negative number, else 0.
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function readableTime(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}
