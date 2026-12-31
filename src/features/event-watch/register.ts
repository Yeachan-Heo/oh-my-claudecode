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

/** A failed read of this process's own start identity is not repeated sooner than this. */
const OWN_IDENTITY_RETRY_MS = 60_000;

/** A pending claim is held for this long without a check of its owner; after that it is held only while its owner lives. */
export const CLAIM_EXPIRY_MS = 2 * 60_000;

/** No pending claim holds its event longer than this, whatever its owner: a stuck send must not block the event for good. */
export const CLAIM_MAX_AGE_MS = 24 * 60 * 60_000;

/** Ids whose release failed in this process, keyed by file and id: the next claim by this process frees its own pending record. */
const unreleased = new Set<string>();

/** Ids that were sent but whose `delivered` record failed to write: the next claim by this process reports them delivered. */
const unrecorded = new Set<string>();

function memoryKey(file: string, eventId: string): string {
  return `${file}\n${eventId}`;
}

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

let ownIdentity: string | null = null;
/** When the last failed read of this process's identity started: a failed read is retried at most once a minute. */
let ownIdentityFailedAt: number | null = null;

/**
 * The start identity of this process. A failed read is retried at most once per OWN_IDENTITY_RETRY_MS, so an unavailable
 * PowerShell does not stall every claim. On Windows each read starts PowerShell, so a successful read is kept.
 */
function ownStartIdentity(): string | null {
  if (ownIdentity !== null) return ownIdentity;
  const now = Date.now();
  if (ownIdentityFailedAt !== null && now - ownIdentityFailedAt < OWN_IDENTITY_RETRY_MS) return null;
  ownIdentity = getProcessStartIdentitySync(process.pid);
  ownIdentityFailedAt = ownIdentity === null ? now : null;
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
 * A delivered record always counts. A pending one counts while its send is recent; after that, while `ownerLive` says its
 * owner lives, and never past CLAIM_MAX_AGE_MS. A send of a large repository copy may take longer than CLAIM_EXPIRY_MS, and
 * another observer must not send it again.
 */
function claimHeld(record: ClaimRecord, nowMs: number, ownerLive: (owner: ClaimOwner) => boolean): boolean {
  if (record.state === 'delivered') return true;
  const age = nowMs - record.at;
  if (age >= CLAIM_MAX_AGE_MS) return false;
  return age < CLAIM_EXPIRY_MS || ownerLive(record.owner);
}

function lineOf(record: ClaimRecord): string {
  if (record.state === 'delivered') return `delivered\t${record.at}\t${record.eventId}\n`;
  return `pending\t${record.at}\t${record.owner.pid}\t${record.owner.identity ?? ''}\t${record.eventId}\n`;
}

/**
 * Writes the records that still count, the newest MAX_CLAIMED_IDS of them. The owners of other events are checked by pid
 * only: a start identity is read only for the event being claimed (see claimEventId).
 */
function writeRecords(file: string, records: readonly ClaimRecord[], nowMs: number): void {
  const live = records
    .filter((record) => claimHeld(record, nowMs, (owner) => isProcessAlive(owner.pid)))
    .slice(-MAX_CLAIMED_IDS);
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
  const key = memoryKey(file, eventId);
  const owner: ClaimOwner = { pid: process.pid, identity: ownStartIdentity() };
  // The holder of this id is read and its owner checked before the lock is taken, so a slow check does not hold up the
  // other writer. Only this id's holder is checked, and only once its claim is older than CLAIM_EXPIRY_MS.
  const before = readRecords(file).find((record) => record.eventId === eventId);
  const age = before === undefined ? 0 : nowMs - before.at;
  const beforeLive = before?.state === 'pending' && age >= CLAIM_EXPIRY_MS && age < CLAIM_MAX_AGE_MS && ownerAlive(before.owner);
  return withLock(dir, (): ClaimResult => {
    const records = readRecords(file);
    const existing = records.find((record) => record.eventId === eventId);
    if (existing?.state === 'delivered') return 'delivered';
    const others = records.filter((record) => record.eventId !== eventId);
    if (unrecorded.has(key)) {
      writeRecords(file, [...others, { state: 'delivered', at: nowMs, eventId }], nowMs);
      unrecorded.delete(key);
      return 'delivered';
    }
    const holds = (record: ClaimRecord): boolean =>
      claimHeld(record, nowMs, (holder) =>
        before !== undefined && lineOf(before) === lineOf(record) ? beforeLive : ownerAlive(holder),
      );
    // This process's own pending record after a failed release is free: the send it belonged to is over.
    const ownUnreleased = existing?.state === 'pending' && existing.owner.pid === process.pid && unreleased.has(key);
    if (existing !== undefined && !ownUnreleased && holds(existing)) return 'busy';
    writeRecords(file, [...others, { state: 'pending', at: nowMs, eventId, owner }], nowMs);
    unreleased.delete(key);
    return 'claimed';
  });
}

/**
 * Marks a claimed id as delivered, so later observations of the same transition are duplicates. A failed write is
 * remembered in this process, and the error is thrown: the next claim here reports the id delivered.
 */
export function recordEventDelivered(eventId: string, dir: string = eventWatchStateDir(), nowMs: number = Date.now()): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'claimed-events.txt');
  const key = memoryKey(file, eventId);
  try {
    withLock(dir, () => {
      const others = readRecords(file).filter((record) => record.eventId !== eventId);
      writeRecords(file, [...others, { state: 'delivered', at: nowMs, eventId }], nowMs);
    });
  } catch (error) {
    unrecorded.add(key);
    throw error;
  }
  unrecorded.delete(key);
  unreleased.delete(key);
}

/**
 * Forgets a claim whose send failed, so the next observation can send it again. A failed write is remembered in this
 * process, and the error is thrown: the next claim here frees the claim.
 */
export function releaseEventId(eventId: string, dir: string = eventWatchStateDir(), nowMs: number = Date.now()): void {
  const file = join(dir, 'claimed-events.txt');
  const key = memoryKey(file, eventId);
  if (!existsSync(file)) return;
  try {
    withLock(dir, () => {
      writeRecords(file, readRecords(file).filter((record) => record.eventId !== eventId || record.state !== 'pending'), nowMs);
    });
  } catch (error) {
    unreleased.add(key);
    throw error;
  }
  unreleased.delete(key);
}
