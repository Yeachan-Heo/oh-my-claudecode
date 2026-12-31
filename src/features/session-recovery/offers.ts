/**
 * Offers of `omc recover`: the interrupted sessions an operator dismissed, and the resumes reserved or failed. They are kept in
 * <globalRoot>/recover/offers.json and changed under a file lock. An offer belongs to one interruption, the hash of the host pid,
 * host start, boot time and unreadable-host flag of the session record: a later interruption (a new record) is a new offer.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { isSafeSessionId, type RecoverRecord } from '../../../scripts/lib/session-recover.mjs';
import type { ProcessLookup } from './scan.js';

export type OfferState = 'dismissed' | 'reserved' | 'failed';

export interface Offer {
  session_id: string;
  interruption: string;
  state: OfferState;
  at: string;
  owner_pid: number | null;
  owner_start: string | null;
  reason: string | null;
  /** Set right before tmux starts: from then on the session can run although the owner is gone. */
  launching?: true;
}

export interface OfferTarget {
  sessionId: string;
  interruption: string;
}

/** A reservation holds this long after it was taken, unless its owner is gone first. */
export const RESERVATION_MS = 10 * 60_000;
/** Offers older than this are dropped on the next write. */
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const LOCK_OPTIONS = { timeoutMs: 5_000, retryDelayMs: 25 };
const STATES: readonly unknown[] = ['dismissed', 'reserved', 'failed'];

export function offersPath(globalRoot: string): string {
  return join(globalRoot, 'recover', 'offers.json');
}

export function offersUnreadableMessage(globalRoot: string): string {
  return `${offersPath(globalRoot)} is unreadable; fix or remove it`;
}

/**
 * The interruption a session record names: sha256 of its host pid, host start, boot time and `hostUnreadable` (true or false; a record
 * without the field is false). The flag is part of it: clearing an unreadable host leaves the other three fields as they were.
 */
export function interruptionOfRecord(record: RecoverRecord | null): string {
  const fields = [record?.hostPid, record?.hostStart, record?.bootTime, record?.hostUnreadable === true].map(String).join('|');
  return createHash('sha256').update(fields).digest('hex');
}

/**
 * The recover record of a session, read from the path `resolveSessionStatePaths` gives; the hook writes the same file. Null when the
 * file is missing or unreadable, when it is not a JSON object, or when the session id is rejected (by isSafeSessionId, the hook's rule,
 * or by the state path).
 */
export function readSessionRecoverRecord(omcRoot: string, sessionId: string): RecoverRecord | null {
  if (!isSafeSessionId(sessionId)) return null;
  let path: string;
  try {
    path = resolveSessionStatePaths('recover', sessionId, undefined, { omcRoot, fileName: 'recover.json' }).sessionScoped;
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as RecoverRecord) : null;
  } catch {
    return null;
  }
}

/** The interruption the session record of this session names now (see interruptionOfRecord). */
export function interruptionOf(omcRoot: string, sessionId: string): string {
  return interruptionOfRecord(readSessionRecoverRecord(omcRoot, sessionId));
}

function isOffer(value: unknown): value is Offer {
  if (typeof value !== 'object' || value === null) return false;
  const offer = value as Record<string, unknown>;
  return typeof offer.session_id === 'string'
    && typeof offer.interruption === 'string'
    && STATES.includes(offer.state)
    && typeof offer.at === 'string'
    && (typeof offer.owner_pid === 'number' || offer.owner_pid === null)
    && (typeof offer.owner_start === 'string' || offer.owner_start === null)
    && (typeof offer.reason === 'string' || offer.reason === null)
    && (offer.launching === undefined || offer.launching === true);
}

export type OffersRead = { ok: true; offers: Offer[] } | { ok: false };

/** The offers of the state root; none when the file is missing. `ok: false` when the file exists but is not a valid offers file. */
export function readOffers(globalRoot: string): OffersRead {
  const path = offersPath(globalRoot);
  if (!existsSync(path)) return { ok: true, offers: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { schema_version?: unknown; offers?: unknown };
    if (parsed.schema_version === 1 && Array.isArray(parsed.offers) && parsed.offers.every(isOffer)) {
      return { ok: true, offers: parsed.offers as Offer[] };
    }
  } catch {
    // Not JSON: reported as unreadable below.
  }
  return { ok: false };
}

/** The offer of this interruption of the session, if there is one. */
export function offerOfInterruption(offers: Offer[], target: OfferTarget): Offer | undefined {
  return offers.find((offer) => offer.session_id === target.sessionId && offer.interruption === target.interruption);
}

function locked<T>(globalRoot: string, change: () => T): T {
  mkdirSync(dirname(offersPath(globalRoot)), { recursive: true });
  return withFileLockSync(`${offersPath(globalRoot)}.lock`, change, LOCK_OPTIONS);
}

/** The offers as they are now, read under the lock. Throws when the file is unreadable: a change never overwrites it. */
function current(globalRoot: string): Offer[] {
  const read = readOffers(globalRoot);
  if (!read.ok) throw new Error(offersUnreadableMessage(globalRoot));
  return read.offers;
}

function save(globalRoot: string, offers: Offer[], nowMs: number): void {
  const kept = offers.filter((offer) => nowMs - Date.parse(offer.at) < RETENTION_MS);
  atomicWriteFileSync(offersPath(globalRoot), `${JSON.stringify({ schema_version: 1, offers: kept }, null, 2)}\n`);
}

/** The offers with `offer` in place of the offer of the same session. */
function withOffer(offers: Offer[], offer: Offer): Offer[] {
  return [...offers.filter((other) => other.session_id !== offer.session_id), offer];
}

function offerOf(
  target: OfferTarget,
  state: OfferState,
  nowMs: number,
  owner: Pick<Offer, 'owner_pid' | 'owner_start' | 'reason'>,
): Offer {
  return { session_id: target.sessionId, interruption: target.interruption, state, at: new Date(nowMs).toISOString(), ...owner };
}

/** A reservation of the same interruption still holds: it is reserved, young, and its owner is alive (or the resume can have started). */
function isHeld(offer: Offer, nowMs: number, lookup: ProcessLookup): boolean {
  if (offer.state !== 'reserved' || nowMs - Date.parse(offer.at) >= RESERVATION_MS) return false;
  // A started resume has no owner left to check, and an owner that died while tmux started the session can have left it running:
  // both hold until the record changes or the reservation expires.
  if (offer.owner_pid === null || offer.launching) return true;
  try {
    const info = lookup(offer.owner_pid);
    return info !== null && (offer.owner_start === null || info.start === offer.owner_start);
  } catch {
    return true;
  }
}

function ownStart(lookup: ProcessLookup): string | null {
  try {
    return lookup(process.pid)?.start ?? null;
  } catch {
    return null;
  }
}

/** The process a reservation was taken by: its pid and its start as read then (null when the start did not read). */
export interface ReservationOwner {
  pid: number;
  start: string | null;
}

export type ReserveResult =
  | { outcome: 'reserved'; owner: ReservationOwner }
  | { outcome: 'held' | 'settled' | 'changed' };

/**
 * Reserves the resume of one interruption for this process and returns the owner it wrote, which `settleOffer` needs to end the
 * reservation. `changed` when the session record in `omcRoot` no longer names the interruption of `target` (it changed after the
 * scan): nothing is written. `held` when a live reservation of it is held by another process. With `auto`, an interruption already
 * dismissed or failed is not offered again: `settled`, and the existing entry is left as it is.
 */
export function reserveOffer(
  globalRoot: string,
  omcRoot: string,
  target: OfferTarget,
  lookup: ProcessLookup,
  nowMs: number,
  options: { auto?: boolean } = {},
): ReserveResult {
  return locked(globalRoot, (): ReserveResult => {
    if (interruptionOf(omcRoot, target.sessionId) !== target.interruption) return { outcome: 'changed' };
    const offers = current(globalRoot);
    const existing = offers.find((offer) => offer.session_id === target.sessionId);
    if (existing?.interruption === target.interruption) {
      if (options.auto && (existing.state === 'dismissed' || existing.state === 'failed')) return { outcome: 'settled' };
      if (isHeld(existing, nowMs, lookup)) return { outcome: 'held' };
    }
    const owner: ReservationOwner = { pid: process.pid, start: ownStart(lookup) };
    const reserved = offerOf(target, 'reserved', nowMs, { owner_pid: owner.pid, owner_start: owner.start, reason: null });
    save(globalRoot, withOffer(offers, reserved), nowMs);
    return { outcome: 'reserved', owner };
  });
}

function isReservationOf(offer: Offer | undefined, target: OfferTarget, owner: ReservationOwner): offer is Offer {
  return offer?.interruption === target.interruption
    && offer.state === 'reserved'
    && offer.owner_pid === owner.pid
    && offer.owner_start === owner.start;
}

/**
 * Records that `owner` is about to start the session, so the reservation holds even if this process dies before `settleOffer`. The
 * session must be started only when this returns `marked`. `held` when the offer is no longer that reservation: nothing is written.
 * `changed` when the session record in `omcRoot` no longer names the interruption (the session was started elsewhere after the
 * reservation): the reservation is dropped.
 */
export function markLaunching(
  globalRoot: string,
  omcRoot: string,
  target: OfferTarget,
  owner: ReservationOwner,
  nowMs: number,
): 'marked' | 'held' | 'changed' {
  return locked(globalRoot, () => {
    const offers = current(globalRoot);
    const existing = offers.find((offer) => offer.session_id === target.sessionId);
    if (!isReservationOf(existing, target, owner)) return 'held';
    if (interruptionOf(omcRoot, target.sessionId) !== target.interruption) {
      save(globalRoot, offers.filter((offer) => offer !== existing), nowMs);
      return 'changed';
    }
    save(globalRoot, withOffer(offers, { ...existing, at: new Date(nowMs).toISOString(), launching: true }), nowMs);
    return 'marked';
  });
}

/**
 * Ends the reservation `owner` took for the interruption: a started resume (`failure` null) keeps it until the record changes or the
 * time runs out; a failed one is recorded with its reason. The offer is left untouched when it is no longer that reservation: its
 * interruption changed, or another owner (or another start of the same pid) holds it now. The owner is compared with the offers file
 * only; the process table is not read again.
 */
export function settleOffer(
  globalRoot: string,
  target: OfferTarget,
  owner: ReservationOwner,
  failure: string | null,
  nowMs: number,
): void {
  locked(globalRoot, () => {
    const offers = current(globalRoot);
    const existing = offers.find((offer) => offer.session_id === target.sessionId);
    if (!isReservationOf(existing, target, owner)) return;
    const ended = { owner_pid: null, owner_start: null, reason: failure };
    const state: OfferState = failure === null ? 'reserved' : 'failed';
    save(globalRoot, withOffer(offers, offerOf(target, state, nowMs, ended)), nowMs);
  });
}

export interface DismissTarget extends OfferTarget {
  omcRoot: string;
}

export interface DismissResult {
  /** Interruptions a live reservation holds; left as they are. */
  held: string[];
  /** Sessions whose record no longer names the interruption of the scan; left untouched. */
  changed: string[];
}

/**
 * Dismisses interrupted sessions: they leave `list` and `auto` until their record changes. An interruption a live reservation holds is
 * left as it is, since another process is resuming it. A target whose session record no longer names the interruption of the scan is
 * left untouched, so a newer offer is neither replaced nor dropped.
 */
export function dismissOffers(globalRoot: string, targets: DismissTarget[], lookup: ProcessLookup, nowMs: number): DismissResult {
  return locked(globalRoot, () => {
    const owner = { owner_pid: null, owner_start: null, reason: null };
    let offers: Offer[] | null = null;
    const held: string[] = [];
    const changed: string[] = [];
    for (const target of targets) {
      if (interruptionOf(target.omcRoot, target.sessionId) !== target.interruption) {
        changed.push(target.sessionId);
        continue;
      }
      offers ??= current(globalRoot);
      const existing = offers.find((offer) => offer.session_id === target.sessionId);
      if (existing?.interruption === target.interruption && isHeld(existing, nowMs, lookup)) {
        held.push(target.sessionId);
        continue;
      }
      offers = withOffer(offers, offerOf(target, 'dismissed', nowMs, owner));
    }
    if (offers !== null) save(globalRoot, offers, nowMs);
    return { held, changed };
  });
}
