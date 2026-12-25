/**
 * Per-PR watch records, one JSON file each under the global OMC state root (pr-watch/<host>__<owner>__<repo>__<number>.json).
 * The root is global, not per project, because one daemon watches PRs bound to several directories.
 * Every change is a read-modify-write under a lock file, so a hook and the wake script cannot deliver an event twice.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import type { CommentCursors } from './comments.js';
import type { PrWatchEvent, PrWatchMemory } from './transitions.js';

/** Identity of one watched PR: GitHub host, owner, repository and number. */
export interface PrKey {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

export interface PrWatchBinding {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly role?: string;
}

export interface PrWatchRecord extends PrWatchMemory {
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
  addedAtMs: number;
  binding: PrWatchBinding;
  pending: PrWatchEvent[];
  delivered: PrWatchEvent[];
  commentCursors: CommentCursors;
  /** Comment and review keys already read (delivered or the session's own). An edit of one of them does not wake the session. */
  seenCommentKeys: string[];
  lastPollMs?: number;
  postedCommentIds: string[];
}

export interface AddWatchInput extends PrKey {
  readonly url: string;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly role?: string;
  readonly nowMs: number;
}

/** A pending event. `id` names it for confirmPending; `event` is what the session reads. */
export interface PendingItem {
  readonly id: string;
  readonly event: PrWatchEvent;
}

const DELIVERED_KEEP = 100;
const POSTED_IDS_KEEP = 500;
const LOCK_STALE_MS = 10_000;
const LOCK_ATTEMPTS = 2_000;
const LOCK_WAIT_MS = 5;
const NAME_PART = /^[A-Za-z0-9._-]+$/;
const POSTED_LINK = /https:\/\/([A-Za-z0-9.-]+)\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)#(issuecomment-\d+|discussion_r\d+|pullrequestreview-\d+)/g;
const SHORTENED_MARK = '\n[omc pr-watch: event shortened to fit the delivery limit]';
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** The directory of the watch records: pr-watch/ under the global OMC state root. */
export function prWatchRoot(): string {
  return getGlobalOmcStatePath('pr-watch');
}

function recordPath(root: string, key: PrKey): string {
  const { host, owner, repo, number } = key;
  for (const part of [host, owner, repo]) {
    if (!NAME_PART.test(part) || part === '.' || part === '..') {
      throw new Error(`not a GitHub host, owner or repo: ${host}/${owner}/${repo}`);
    }
  }
  if (!Number.isInteger(number) || number < 1) throw new Error(`not a pull request number: ${number}`);
  return join(root, `${host}__${owner}__${repo}__${number}.json`);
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

/** Removes a lock older than LOCK_STALE_MS. False when it was not removed, so the caller counts the attempt and waits. */
function attemptStale(lock: string): boolean {
  try {
    if (Date.now() - statSync(lock).mtimeMs <= LOCK_STALE_MS) return false;
    unlinkSync(lock);
    return true;
  } catch {
    return false;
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
 * Creates the watch for a PR, or rebinds an existing one to this directory and session. A closed or merged record is
 * resumed: its end state and the conflict and CI memory are cleared, so the next read reports the PR afresh.
 */
export function addWatch(input: AddWatchInput, root: string = prWatchRoot()): PrWatchRecord {
  const file = recordPath(root, input);
  return withRecordLock(file, () => {
    const record: PrWatchRecord = readRecordFile(file) ?? {
      host: input.host,
      owner: input.owner,
      repo: input.repo,
      number: input.number,
      url: input.url,
      addedAtMs: input.nowMs,
      binding: { cwd: '' },
      pending: [],
      delivered: [],
      commentCursors: {},
      seenCommentKeys: [],
      postedCommentIds: [],
    };
    if (record.lastState === 'CLOSED' || record.lastState === 'MERGED') {
      delete record.lastState;
      delete record.ciFiredHead;
      delete record.conflicting;
    }
    record.binding = {
      cwd: resolve(input.cwd),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.role ? { role: input.role } : {}),
    };
    writeRecordFile(file, record);
    return record;
  });
}

/** Stops watching a PR. Returns false when it was not watched. */
export function removeWatch(key: PrKey, root: string = prWatchRoot()): boolean {
  const file = recordPath(root, key);
  return withRecordLock(file, () => {
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  });
}

export function readRecord(key: PrKey, root: string = prWatchRoot()): PrWatchRecord | undefined {
  return readRecordFile(recordPath(root, key));
}

/** A watch record, as opposed to another JSON file in the same directory (the wake script's waiter-<session>.json). */
function isRecord(value: PrWatchRecord | undefined): value is PrWatchRecord {
  return value !== undefined && typeof value.host === 'string' && typeof value.owner === 'string' && typeof value.binding?.cwd === 'string';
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
  key: PrKey,
  change: (record: PrWatchRecord) => void,
  root: string = prWatchRoot(),
): PrWatchRecord {
  const file = recordPath(root, key);
  return withRecordLock(file, () => {
    const record = readRecordFile(file);
    if (!record) throw new Error(`not watched: ${key.host}/${key.owner}/${key.repo}#${key.number}`);
    change(record);
    writeRecordFile(file, record);
    return record;
  });
}

/** Identifies one pending event across records: the PR plus the event key. */
function pendingId(record: PrKey, event: PrWatchEvent): string {
  return `${record.host}/${record.owner}/${record.repo}#${record.number}:${event.key}`;
}

/** Records with pending events for this directory and, when bound to one, this session. */
function boundRecords(cwd: string, sessionId: string, root: string): PrWatchRecord[] {
  const dir = resolve(cwd);
  return listRecords(root).filter((record) => record.pending.length > 0 && record.binding.cwd === dir
    && (record.binding.sessionId === undefined || record.binding.sessionId === sessionId));
}

/**
 * Takes pending events in order while they fit in `budget` bytes. An event that alone does not fit is taken shortened,
 * with an explicit marker, so one long event cannot block the queue; this happens only when `mayShorten` (nothing was taken
 * from this claim before it). Otherwise the event stays pending for the next claim, and a shortened event is never sent
 * ahead of a whole one.
 */
function takeWithin(pending: readonly PrWatchEvent[], budget: number, mayShorten: boolean): { taken: PrWatchEvent[]; left: PrWatchEvent[]; used: number } {
  const taken: PrWatchEvent[] = [];
  let used = 0;
  while (taken.length < pending.length) {
    const event = pending[taken.length];
    const size = Buffer.byteLength(event.summary);
    if (used + size > budget) break;
    taken.push(event);
    used += size;
  }
  if (mayShorten && taken.length === 0 && pending.length > 0) {
    const first = pending[0];
    const keep = Math.max(0, budget - Buffer.byteLength(SHORTENED_MARK));
    const summary = Buffer.from(first.summary).subarray(0, keep).toString('utf8') + SHORTENED_MARK;
    return { taken: [{ ...first, summary }], left: pending.slice(1), used: Buffer.byteLength(summary) };
  }
  return { taken, left: pending.slice(taken.length), used };
}

/**
 * The pending events for this directory and session, without taking them: what a claim with the same `maxBytes` would take,
 * in the same order and with the same shortening rule. Confirm their ids once they are shown.
 */
export function peekPending(
  cwd: string,
  sessionId: string,
  root: string = prWatchRoot(),
  maxBytes: number = Number.POSITIVE_INFINITY,
): PendingItem[] {
  const items: PendingItem[] = [];
  let budget = maxBytes;
  for (const record of boundRecords(cwd, sessionId, root)) {
    if (budget <= 0) break;
    const part = takeWithin(record.pending, budget, items.length === 0);
    for (const event of part.taken) items.push({ id: pendingId(record, event), event });
    budget -= part.used;
  }
  return items;
}

/** Marks the pending events with these ids delivered. Ids that are no longer pending are ignored. */
export function confirmPending(ids: readonly string[], root: string = prWatchRoot()): void {
  const wanted = new Set(ids);
  if (wanted.size === 0) return;
  for (const record of listRecords(root)) {
    if (!record.pending.some((event) => wanted.has(pendingId(record, event)))) continue;
    mutateRecord(record, (locked) => {
      const confirmed = locked.pending.filter((event) => wanted.has(pendingId(locked, event)));
      locked.delivered = [...locked.delivered, ...confirmed].slice(-DELIVERED_KEEP);
      locked.pending = locked.pending.filter((event) => !wanted.has(pendingId(locked, event)));
    }, root);
  }
}

/**
 * Moves the pending events of every PR bound to this directory (and to this session, when bound to one) into delivered,
 * and returns them. At most `maxBytes` of summary text is taken; the rest stays pending for the next claim.
 * A second call, or a call from a second process, returns only what was not yet taken.
 */
export function claimPending(
  cwd: string,
  sessionId: string,
  root: string = prWatchRoot(),
  maxBytes: number = Number.POSITIVE_INFINITY,
): PrWatchEvent[] {
  const taken: PrWatchEvent[] = [];
  let budget = maxBytes;
  for (const record of boundRecords(cwd, sessionId, root)) {
    if (budget <= 0) break;
    mutateRecord(record, (locked) => {
      const part = takeWithin(locked.pending, budget, taken.length === 0);
      taken.push(...part.taken);
      locked.delivered = [...locked.delivered, ...part.taken].slice(-DELIVERED_KEEP);
      locked.pending = part.left;
      budget -= part.used;
    }, root);
  }
  return taken;
}

/**
 * Remembers comment keys (issuecomment-<id>, discussion_r<id>, pullrequestreview-<id>) for every PR link in gh output,
 * so the watch skips the session's own comments. Returns how many keys were new.
 */
export function recordPostedComments(text: string, root: string = prWatchRoot()): number {
  let added = 0;
  for (const match of text.matchAll(POSTED_LINK)) {
    const [, host, owner, repo, number, key] = match;
    const pr: PrKey = { host: host.toLowerCase(), owner, repo, number: Number(number) };
    if (!readRecord(pr, root)) continue;
    mutateRecord(pr, (record) => {
      if (record.postedCommentIds.includes(key)) return;
      record.postedCommentIds = [...record.postedCommentIds, key].slice(-POSTED_IDS_KEEP);
      added += 1;
    }, root);
  }
  return added;
}
