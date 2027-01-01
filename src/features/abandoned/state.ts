// The state of the abandoned-leftover sweep: each leftover team or process seen so far, its last verdict, and what the session
// hook has already reported. Every write runs under one lock on the file, so the sweep and the hook never interleave. Nothing
// here stops anything. A file that cannot be read or does not match the schema is read as empty: its entries are forgotten,
// so their waiting starts again, and a broken file never makes a leftover eligible to stop.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { withStateFileLockSync } from '../../../scripts/lib/state-lock.mjs';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

export const ABANDONED_SCHEMA_VERSION = 1;

const KINDS: readonly string[] = ['team', 'process'];
const STATES = ['waiting', 'busy', 'unknown', 'stopped', 'refused'] as const;
/** A stopped or refused entry leaves the state this long after it was reported. */
const KEEP_REPORTED_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_ATTEMPTS = 50;

export type AbandonedKind = 'team' | 'process';
export type AbandonedState = (typeof STATES)[number];

export interface AbandonedItem {
  /** `team:<instance_id>:<leader pid>:<start>` for a team, `process:<record id>` for a process. */
  key: string;
  kind: AbandonedKind;
  name: string;
  cwd: string;
  first_seen_at: string;
  checked_at: string;
  state: AbandonedState;
  cause: string;
  evidence: string;
  /** The state and the time of the last message the session hook showed for this entry. */
  notified_state: AbandonedState | null;
  notified_at: string | null;
}

export interface AbandonedFile {
  schema_version: typeof ABANDONED_SCHEMA_VERSION;
  items: AbandonedItem[];
}

/** Read of the state. `broken` is true when the file exists but cannot be used; `items` is then empty. */
export interface AbandonedRead {
  broken: boolean;
  items: AbandonedItem[];
}

/** Wait limits of the state lock. An unset value keeps the default of withStateFileLockSync. */
export interface StateLockBudget {
  busyTimeoutMs?: number;
  processProbeTimeoutMs?: number;
  overallTimeoutMs?: number;
}

export interface AbandonedStateOptions {
  /** The state file; the global OMC state file by default. */
  file?: string;
  budget?: StateLockBudget;
}

/** `acquired: false` means the lock was not taken, so nothing was read or written. */
export type AbandonedUpdate = { acquired: false } | ({ acquired: true } & AbandonedRead);

/** The global OMC state file of the abandoned sweep. */
export function abandonedStateFile(): string {
  return getGlobalOmcStatePath('abandoned', 'state.json');
}

/** Reads the state without the lock. Writes are whole-file renames, so a read sees either the old or the new file. */
export function readAbandonedState(file: string = abandonedStateFile()): AbandonedRead {
  return readStored(file);
}

/**
 * Applies `change` to the stored items under the lock, then writes the result. The entries that `change` returns keep the
 * notified_state and notified_at the file holds for their key, so a rewrite never forgets what the hook showed. Stopped and
 * refused entries are dropped once KEEP_REPORTED_MS has passed since they were reported.
 */
export function updateAbandonedState(
  change: (items: AbandonedItem[]) => AbandonedItem[],
  now: number,
  options: AbandonedStateOptions = {},
): AbandonedUpdate {
  return rewrite((stored) => keepReported(change(stored), stored), now, options);
}

/**
 * Under the lock, `pick` chooses the entries to mark from the stored items; each chosen entry gets its current state and `now`
 * as the notified_state and notified_at. `pick` runs only when the lock is taken, so the choice and the marking never interleave.
 */
export function markNotified(
  pick: (items: readonly AbandonedItem[]) => readonly string[],
  now: number,
  options: AbandonedStateOptions = {},
): AbandonedUpdate {
  const at = new Date(now).toISOString();
  return rewrite((stored) => {
    const marked = new Set(pick(stored));
    return stored.map((item) => (marked.has(item.key) ? { ...item, notified_state: item.state, notified_at: at } : item));
  }, now, options);
}

function rewrite(body: (stored: AbandonedItem[]) => AbandonedItem[], now: number, options: AbandonedStateOptions): AbandonedUpdate {
  const file = options.file ?? abandonedStateFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const budget = options.budget ?? {};
  const locked: { acquired: boolean; value?: AbandonedRead } = withStateFileLockSync(
    file,
    () => {
      const stored = readStored(file);
      const items = dropReportedLongAgo(body(stored.items), now);
      assertUniqueKeys(items);
      // A file that is already current stays as it is. A broken file is replaced by a valid one.
      if (stored.broken || JSON.stringify(items) !== JSON.stringify(stored.items)) {
        atomicWriteFileSync(file, `${JSON.stringify({ schema_version: ABANDONED_SCHEMA_VERSION, items }, null, 2)}\n`);
      }
      return { broken: stored.broken, items };
    },
    false,
    LOCK_ATTEMPTS,
    budget.busyTimeoutMs,
    budget.processProbeTimeoutMs,
    budget.overallTimeoutMs,
  );
  if (!locked.acquired || locked.value === undefined) return { acquired: false };
  return { acquired: true, ...locked.value };
}

function readStored(file: string): AbandonedRead {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    // A file that is not there yet holds no entries; one that cannot be read is broken.
    return (err as { code?: unknown }).code === 'ENOENT' ? { broken: false, items: [] } : { broken: true, items: [] };
  }
  const items = parseItems(text);
  return items === null ? { broken: true, items: [] } : { broken: false, items };
}

/** The items of a file that matches the schema, or null for any file that does not: bad JSON, another version, a bad entry or a repeated key. */
function parseItems(text: string): AbandonedItem[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(data) || data.schema_version !== ABANDONED_SCHEMA_VERSION || !Array.isArray(data.items)) return null;
  const keys = new Set<string>();
  const items: AbandonedItem[] = [];
  for (const raw of data.items) {
    if (!isItem(raw) || keys.has(raw.key)) return null;
    keys.add(raw.key);
    items.push(raw);
  }
  return items;
}

function isItem(value: unknown): value is AbandonedItem {
  return isRecord(value)
    && typeof value.key === 'string' && value.key !== ''
    && typeof value.kind === 'string' && KINDS.includes(value.kind)
    && typeof value.name === 'string'
    && typeof value.cwd === 'string'
    && isTime(value.first_seen_at)
    && isTime(value.checked_at)
    && isState(value.state)
    && typeof value.cause === 'string'
    && typeof value.evidence === 'string'
    && (value.notified_state === null || isState(value.notified_state))
    && (value.notified_at === null || isTime(value.notified_at));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isState(value: unknown): value is AbandonedState {
  return typeof value === 'string' && (STATES as readonly string[]).includes(value);
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function keepReported(items: AbandonedItem[], stored: readonly AbandonedItem[]): AbandonedItem[] {
  const before = new Map(stored.map((item) => [item.key, item]));
  return items.map((item) => {
    const old = before.get(item.key);
    return old === undefined ? item : { ...item, notified_state: old.notified_state, notified_at: old.notified_at };
  });
}

function dropReportedLongAgo(items: AbandonedItem[], now: number): AbandonedItem[] {
  return items.filter((item) => !(
    (item.state === 'stopped' || item.state === 'refused')
    && item.notified_at !== null
    && now - Date.parse(item.notified_at) >= KEEP_REPORTED_MS
  ));
}

function assertUniqueKeys(items: readonly AbandonedItem[]): void {
  const keys = new Set<string>();
  for (const item of items) {
    if (keys.has(item.key)) throw new Error(`the abandoned state holds the key ${item.key} twice`);
    keys.add(item.key);
  }
}
