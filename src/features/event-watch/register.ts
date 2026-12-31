import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { eventWatchStateDir } from './paths.js';

/** Claim records kept for deduplication; the oldest are dropped first. */
const MAX_CLAIMED_IDS = 5000;

/** The daemon and the webhook listener share this file; wait for the other writer instead of failing. */
const CLAIM_LOCK_TIMEOUT_MS = 5000;

/** A claim held for a send still in progress counts as taken for this long; an older one belonged to a process that stopped. */
export const CLAIM_EXPIRY_MS = 2 * 60_000;

/** `pending`: a send of this event is in progress. `delivered`: sent, or handled without a send. */
type ClaimState = 'pending' | 'delivered';

interface ClaimRecord {
  state: ClaimState;
  /** Milliseconds since the epoch when the record was written. */
  at: number;
  eventId: string;
}

/**
 * `claimed`: the id was free and is now pending for the caller. `delivered`: it was delivered before.
 * `busy`: another caller holds it pending and that claim has not expired.
 */
export type ClaimResult = 'claimed' | 'delivered' | 'busy';

/** One record per line: state, time and id, separated by tabs. Lines that do not parse are dropped. */
function readRecords(file: string): ClaimRecord[] {
  if (!existsSync(file)) return [];
  const records: ClaimRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const [state, at, ...rest] = line.split('\t');
    const eventId = rest.join('\t');
    if ((state !== 'pending' && state !== 'delivered') || !Number.isFinite(Number(at)) || eventId === '') continue;
    records.push({ state, at: Number(at), eventId });
  }
  return records;
}

/** Writes the records that still count: every delivered one, and each pending one whose claim has not expired. */
function writeRecords(file: string, records: readonly ClaimRecord[], nowMs: number): void {
  const live = records
    .filter((record) => record.state === 'delivered' || nowMs - record.at < CLAIM_EXPIRY_MS)
    .slice(-MAX_CLAIMED_IDS);
  atomicWriteFileSync(file, live.map((record) => `${record.state}\t${record.at}\t${record.eventId}\n`).join(''));
}

function withLock<T>(dir: string, action: () => T): T {
  return withFileLockSync(join(dir, 'claimed-events.lock'), action, { timeoutMs: CLAIM_LOCK_TIMEOUT_MS });
}

/**
 * Claims an event id across processes. The polling daemon and the webhook
 * listener both report the same transition; the first claim sends it.
 */
export function claimEventId(eventId: string, dir: string = eventWatchStateDir(), nowMs: number = Date.now()): ClaimResult {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'claimed-events.txt');
  return withLock(dir, (): ClaimResult => {
    const records = readRecords(file);
    const existing = records.find((record) => record.eventId === eventId);
    if (existing?.state === 'delivered') return 'delivered';
    if (existing !== undefined && nowMs - existing.at < CLAIM_EXPIRY_MS) return 'busy';
    const others = records.filter((record) => record.eventId !== eventId);
    writeRecords(file, [...others, { state: 'pending', at: nowMs, eventId }], nowMs);
    return 'claimed';
  });
}

/** Marks a claimed id as delivered, so later observations of the same transition are duplicates. */
export function recordEventDelivered(eventId: string, dir: string = eventWatchStateDir(), nowMs: number = Date.now()): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'claimed-events.txt');
  withLock(dir, () => {
    const others = readRecords(file).filter((record) => record.eventId !== eventId);
    writeRecords(file, [...others, { state: 'delivered', at: nowMs, eventId }], nowMs);
  });
}

/** Forgets a claim whose send failed, so the next observation can send it again. */
export function releaseEventId(eventId: string, dir: string = eventWatchStateDir(), nowMs: number = Date.now()): void {
  const file = join(dir, 'claimed-events.txt');
  if (!existsSync(file)) return;
  withLock(dir, () => {
    writeRecords(file, readRecords(file).filter((record) => record.eventId !== eventId || record.state !== 'pending'), nowMs);
  });
}
