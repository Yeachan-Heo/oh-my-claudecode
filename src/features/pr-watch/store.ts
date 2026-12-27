/**
 * Per-PR watch records, one JSON file each under the global OMC state root (pr-watch/<owner>__<repo>__<number>.json).
 * The root is global, not per project, because one daemon watches PRs bound to several directories.
 * Every change is a read-modify-write under a lock file, so a hook and the wake script cannot deliver an event twice.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import type { PrWatchEvent, PrWatchMemory } from './transitions.js';

export interface PrWatchBinding {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly role?: string;
}

export interface PrWatchRecord extends PrWatchMemory {
  owner: string;
  repo: string;
  number: number;
  url: string;
  addedAtMs: number;
  binding: PrWatchBinding;
  pending: PrWatchEvent[];
  delivered: PrWatchEvent[];
  commentCursor?: string;
  lastPollMs?: number;
  postedCommentIds: string[];
}

export interface AddWatchInput {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly role?: string;
  readonly nowMs: number;
}

const DELIVERED_KEEP = 100;
const POSTED_IDS_KEEP = 500;
const LOCK_STALE_MS = 10_000;
const LOCK_ATTEMPTS = 2_000;
const LOCK_WAIT_MS = 5;
const NAME_PART = /^[A-Za-z0-9._-]+$/;
const POSTED_LINK = /https:\/\/[^/\s]+\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)#(issuecomment-\d+|discussion_r\d+)/g;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** The directory of the watch records: pr-watch/ under the global OMC state root. */
export function prWatchRoot(): string {
  return getGlobalOmcStatePath('pr-watch');
}

function recordPath(root: string, owner: string, repo: string, number: number): string {
  if (!NAME_PART.test(owner) || !NAME_PART.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error(`not a GitHub owner/repo: ${owner}/${repo}`);
  }
  if (!Number.isInteger(number) || number < 1) throw new Error(`not a pull request number: ${number}`);
  return join(root, `${owner}__${repo}__${number}.json`);
}

function readRecordFile(file: string): PrWatchRecord | undefined {
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as PrWatchRecord;
}

function writeRecordFile(file: string, record: PrWatchRecord): void {
  atomicWriteJsonSync(file, record);
}

/** Runs fn while holding the lock file of one record. A lock older than LOCK_STALE_MS is taken over (its writer died). */
function withRecordLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attemptStale(lock)) continue;
      if (attempt >= LOCK_ATTEMPTS) throw new Error(`pr-watch record is locked: ${file}`);
      Atomics.wait(sleepCell, 0, 0, LOCK_WAIT_MS);
    }
  }
  try {
    return fn();
  } finally {
    removeQuietly(lock);
  }
}

function attemptStale(lock: string): boolean {
  try {
    if (Date.now() - statSync(lock).mtimeMs <= LOCK_STALE_MS) return false;
    unlinkSync(lock);
    return true;
  } catch {
    // The holder released the lock between the check and the removal: retry at once.
    return true;
  }
}

function removeQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already removed.
  }
}

/**
 * Creates the watch for a PR, or rebinds an existing one to this directory and session. The daemon no longer reads a PR it
 * last saw closed or merged, so adding it again forgets that state: the next cycle reads the PR, which may be open again.
 */
export function addWatch(input: AddWatchInput, root: string = prWatchRoot()): PrWatchRecord {
  const file = recordPath(root, input.owner, input.repo, input.number);
  return withRecordLock(file, () => {
    const record: PrWatchRecord = readRecordFile(file) ?? {
      owner: input.owner,
      repo: input.repo,
      number: input.number,
      url: input.url,
      addedAtMs: input.nowMs,
      binding: { cwd: '' },
      pending: [],
      delivered: [],
      postedCommentIds: [],
    };
    record.binding = {
      cwd: resolve(input.cwd),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.role ? { role: input.role } : {}),
    };
    if (record.lastState !== 'OPEN') delete record.lastState;
    writeRecordFile(file, record);
    return record;
  });
}

/** Stops watching a PR. Returns false when it was not watched. */
export function removeWatch(owner: string, repo: string, number: number, root: string = prWatchRoot()): boolean {
  const file = recordPath(root, owner, repo, number);
  return withRecordLock(file, () => {
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  });
}

export function readRecord(owner: string, repo: string, number: number, root: string = prWatchRoot()): PrWatchRecord | undefined {
  return readRecordFile(recordPath(root, owner, repo, number));
}

/** A watch record, as opposed to another JSON file in the same directory (the wake script's waiter-<session>.json). */
function isRecord(value: PrWatchRecord | undefined): value is PrWatchRecord {
  return value !== undefined && typeof value.owner === 'string' && typeof value.binding?.cwd === 'string';
}

/** Every watched PR, oldest watch first. */
export function listRecords(root: string = prWatchRoot()): PrWatchRecord[] {
  if (!existsSync(root)) return [];
  const records = readdirSync(root)
    // Only record names are read: the wake script rewrites its waiter-<session>.json here, and a half-written one must not be parsed.
    .filter((name) => /__\d+\.json$/.test(name))
    .map((name) => readRecordFile(join(root, name)))
    .filter(isRecord);
  return records.sort((a, b) => a.addedAtMs - b.addedAtMs || a.number - b.number);
}

/** Changes one record under its lock and returns the stored result. */
export function mutateRecord(
  owner: string,
  repo: string,
  number: number,
  change: (record: PrWatchRecord) => void,
  root: string = prWatchRoot(),
): PrWatchRecord {
  const file = recordPath(root, owner, repo, number);
  return withRecordLock(file, () => {
    const record = readRecordFile(file);
    if (!record) throw new Error(`not watched: ${owner}/${repo}#${number}`);
    change(record);
    writeRecordFile(file, record);
    return record;
  });
}

/** A byte budget for one claim: the summaries of the taken events, joined by newlines, stay within maxBytes. */
export interface ClaimLimit {
  readonly maxBytes: number;
}

/**
 * Moves the pending events of every PR bound to this directory (and to this session, when bound to one) into delivered,
 * and returns them, oldest first. A second call, or a call from a second process, returns only what was not yet taken.
 * With a limit, events are taken while their summaries fit in maxBytes. The first event is always taken, so an event longer
 * than the limit is not held back forever (the caller shortens it). An event that does not fit stays pending, and so does
 * every event after it, for the next claim.
 */
export function claimPending(cwd: string, sessionId: string, root: string = prWatchRoot(), limit?: ClaimLimit): PrWatchEvent[] {
  const dir = resolve(cwd);
  const taken: PrWatchEvent[] = [];
  let bytes = 0;
  let full = false;
  for (const record of listRecords(root)) {
    if (full) break;
    if (record.binding.cwd !== dir) continue;
    if (record.binding.sessionId !== undefined && record.binding.sessionId !== sessionId) continue;
    if (record.pending.length === 0) continue;
    mutateRecord(record.owner, record.repo, record.number, (locked) => {
      const batch: PrWatchEvent[] = [];
      for (const event of locked.pending) {
        const count = taken.length + batch.length;
        const cost = Buffer.byteLength(event.summary, 'utf8') + (count > 0 ? 1 : 0);
        if (limit !== undefined && count > 0 && bytes + cost > limit.maxBytes) {
          full = true;
          break;
        }
        bytes += cost;
        batch.push(event);
      }
      if (batch.length === 0) return;
      taken.push(...batch);
      locked.delivered = [...locked.delivered, ...batch].slice(-DELIVERED_KEEP);
      locked.pending = locked.pending.slice(batch.length);
    }, root);
  }
  return taken;
}

/**
 * Remembers comment keys (issuecomment-<id>, discussion_r<id>) for every PR link in gh output, so the watch skips the
 * session's own comments. Returns how many keys were new.
 */
export function recordPostedComments(text: string, root: string = prWatchRoot()): number {
  let added = 0;
  for (const match of text.matchAll(POSTED_LINK)) {
    const [, owner, repo, number, key] = match;
    if (!readRecord(owner, repo, Number(number), root)) continue;
    mutateRecord(owner, repo, Number(number), (record) => {
      if (record.postedCommentIds.includes(key)) return;
      record.postedCommentIds = [...record.postedCommentIds, key].slice(-POSTED_IDS_KEEP);
      added += 1;
    }, root);
  }
  return added;
}
