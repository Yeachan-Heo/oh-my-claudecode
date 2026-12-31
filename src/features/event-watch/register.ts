import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../../platform/process-utils.js';
import { eventWatchStateDir } from './paths.js';

/** Claim records kept for deduplication; the oldest are dropped first. */
const MAX_CLAIMED_IDS = 5000;

/** The daemon and the webhook listener share this file; wait for the other writer instead of failing. */
const CLAIM_LOCK_TIMEOUT_MS = 5000;

/** A pending claim is held for this long without a check of its owner; after that it is held only while its owner lives. */
export const CLAIM_EXPIRY_MS = 2 * 60_000;

/** The process that made a pending claim: its pid and start identity, null where the platform has none. */
interface ClaimOwner {
  pid: number;
  identity: string | null;
}

/** `pending`: a send of this event is in progress, owned by `owner`. `delivered`: sent, or handled without a send. */
type ClaimRecord =
  | { state: 'delivered'; at: number; eventId: string }
  | { state: 'pending'; at: number; eventId: string; owner: ClaimOwner };

/**
 * `claimed`: the id was free and is now pending for the caller. `delivered`: it was delivered before.
 * `busy`: another caller holds it pending and the claim is still held.
 */
export type ClaimResult = 'claimed' | 'delivered' | 'busy';

/**
 * One record per line, fields separated by tabs: `delivered`, time, id; or `pending`, time, owner pid, owner identity (empty
 * where the platform has none), id. Lines that do not parse are dropped; a pending line of the older format is dropped too.
 */
function readRecords(file: string): ClaimRecord[] {
  if (!existsSync(file)) return [];
  const records: ClaimRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const [state, at, ...rest] = line.split('\t');
    if (!Number.isFinite(Number(at))) continue;
    if (state === 'delivered') {
      const eventId = rest.join('\t');
      if (eventId !== '') records.push({ state, at: Number(at), eventId });
    } else if (state === 'pending') {
      const [pid, identity, ...idRest] = rest;
      const eventId = idRest.join('\t');
      if (!/^\d+$/.test(pid) || eventId === '') continue;
      records.push({ state, at: Number(at), eventId, owner: { pid: Number(pid), identity: identity === '' ? null : identity } });
    }
  }
  return records;
}

let ownIdentity: string | null | undefined;

/** The start identity of this process, read once: on Windows each read starts PowerShell. */
function ownStartIdentity(): string | null {
  if (ownIdentity === undefined) ownIdentity = getProcessStartIdentitySync(process.pid);
  return ownIdentity;
}

/**
 * The owner of a pending claim is alive and is not a later process with the same pid. An identity that cannot be read now
 * counts as alive: a failed read must not let another observer send the event again.
 */
function ownerAlive(owner: ClaimOwner): boolean {
  if (!isProcessAlive(owner.pid)) return false;
  if (owner.identity === null) return true;
  const current = owner.pid === process.pid ? ownStartIdentity() : getProcessStartIdentitySync(owner.pid);
  return current === null || current === owner.identity;
}

/**
 * A delivered record always counts. A pending one counts while its send is recent, and after that while its owner is alive:
 * a send of a large repository copy may take longer than CLAIM_EXPIRY_MS, and another observer must not send it again.
 */
function claimHeld(record: ClaimRecord, nowMs: number): boolean {
  if (record.state === 'delivered') return true;
  return nowMs - record.at < CLAIM_EXPIRY_MS || ownerAlive(record.owner);
}

function lineOf(record: ClaimRecord): string {
  if (record.state === 'delivered') return `delivered\t${record.at}\t${record.eventId}\n`;
  return `pending\t${record.at}\t${record.owner.pid}\t${record.owner.identity ?? ''}\t${record.eventId}\n`;
}

/** Writes the records that still count (see claimHeld), the newest MAX_CLAIMED_IDS of them. */
function writeRecords(file: string, records: readonly ClaimRecord[], nowMs: number): void {
  const live = records.filter((record) => claimHeld(record, nowMs)).slice(-MAX_CLAIMED_IDS);
  atomicWriteFileSync(file, live.map(lineOf).join(''));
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
  // Read before the lock is taken, so a slow first read does not hold up the other writer.
  const owner: ClaimOwner = { pid: process.pid, identity: ownStartIdentity() };
  return withLock(dir, (): ClaimResult => {
    const records = readRecords(file);
    const existing = records.find((record) => record.eventId === eventId);
    if (existing?.state === 'delivered') return 'delivered';
    if (existing !== undefined && claimHeld(existing, nowMs)) return 'busy';
    const others = records.filter((record) => record.eventId !== eventId);
    writeRecords(file, [...others, { state: 'pending', at: nowMs, eventId, owner }], nowMs);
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
