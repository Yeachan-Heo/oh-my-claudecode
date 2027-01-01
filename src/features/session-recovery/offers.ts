/**
 * Offers of `omc recover`: the interrupted sessions an operator dismissed, and the resumes reserved or failed. They are kept in
 * <globalRoot>/recover/offers.json and changed under a file lock. An offer belongs to one interruption, the hash of the host pid,
 * host start, boot time and unreadable-host flag of the session record: a later interruption (a new record) is a new offer.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { isSafeSessionId, type RecoverRecord, recoverRecordPath } from '../../../scripts/lib/session-recover.mjs';
import { interruptionOfRecord } from './interruption.js';
import { recordProblem } from './record-check.js';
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

export function offersPath(globalRoot: string): string {
  return join(globalRoot, 'recover', 'offers.json');
}

export function offersUnreadableMessage(globalRoot: string): string {
  return `${offersPath(globalRoot)} is unreadable; fix or remove it`;
}

/**
 * The recover record of a session, read from the path the hook writes it to. Null when the file is missing or unreadable, when it is not
 * a JSON object, or when the session id is rejected by isSafeSessionId (the hook's own rule).
 */
export function readSessionRecoverRecord(omcRoot: string, sessionId: string): RecoverRecord | null {
  if (!isSafeSessionId(sessionId)) return null;
  try {
    return parseRecoverRecord(readFileSync(recoverRecordPath(omcRoot, sessionId), 'utf8'));
  } catch {
    return null;
  }
}

function parseRecoverRecord(text: string): RecoverRecord | null {
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as RecoverRecord) : null;
}

/**
 * The same for a decision that must not take an unreadable record for a missing one: only a file that does not exist gives null.
 * Any other failure to read or parse it throws, and so does a field that the scan would refuse.
 */
export function readSessionRecoverRecordStrict(omcRoot: string, sessionId: string): RecoverRecord | null {
  if (!isSafeSessionId(sessionId)) throw new Error(`${sessionId} is not a valid session id`);
  const path = recoverRecordPath(omcRoot, sessionId);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = parseRecoverRecord(text);
  if (!record) throw new Error(`${path} is not a session record`);
  const problem = recordProblem({ ...record });
  if (problem) throw new Error(`${path} is not a valid session record: ${problem}`);
  return record;
}

/** The interruption the session record of this session names now (see interruptionOfRecord). */
export function interruptionOf(omcRoot: string, sessionId: string): string {
  return interruptionOfRecord(readSessionRecoverRecord(omcRoot, sessionId));
}

/**
 * The offers file. A field this code does not know is kept (passthrough) on the file and on each offer, so a later write does not drop
 * it. An `at` that is not a readable date makes the whole file unreadable: nothing is written over it.
 */
const OfferSchema = z
  .object({
    session_id: z.string(),
    interruption: z.string(),
    state: z.enum(['dismissed', 'reserved', 'failed']),
    at: z.string().refine((at) => !Number.isNaN(Date.parse(at))),
    owner_pid: z.number().nullable(),
    owner_start: z.string().nullable(),
    reason: z.string().nullable(),
    launching: z.literal(true).optional(),
  })
  .passthrough();

const OffersFileSchema = z.object({ schema_version: z.literal(1), offers: z.array(OfferSchema) }).passthrough();

/** The fields an offer has in this code; any other field of an offer is one it does not know. */
const OFFER_FIELDS: ReadonlySet<string> = new Set(Object.keys(OfferSchema.shape));

/** The offers file: its offers, and the fields this code does not know. */
type OffersFile = { schema_version: 1; offers: Offer[]; [field: string]: unknown };

export type OffersRead = { ok: true; offers: Offer[] } | { ok: false };

type OffersFileRead = { ok: true; file: OffersFile } | { ok: false };

/** The offers file as it is on disk; an empty one only when it is missing (ENOENT). `ok: false` when it cannot be read or does not match OffersFileSchema. */
function readOffersFile(globalRoot: string): OffersFileRead {
  const path = offersPath(globalRoot);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, file: { schema_version: 1, offers: [] } };
    // Any other read failure leaves the existing store unreadable rather than reporting it empty: a write must not overwrite it.
    return { ok: false };
  }
  try {
    const parsed = OffersFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return { ok: true, file: parsed.data };
  } catch {
    // Not JSON: reported as unreadable below.
  }
  return { ok: false };
}

/** The offers of the state root; none when the file is missing. `ok: false` when the file exists but is not a valid offers file. */
export function readOffers(globalRoot: string): OffersRead {
  const read = readOffersFile(globalRoot);
  return read.ok ? { ok: true, offers: read.file.offers } : { ok: false };
}

/** The offer of this interruption of the session, if there is one. */
export function offerOfInterruption(offers: Offer[], target: OfferTarget): Offer | undefined {
  return offers.find((offer) => offer.session_id === target.sessionId && offer.interruption === target.interruption);
}

/** The operator dismissed this interruption. Nothing is dismissed while the offers file cannot be read: the session is listed then. */
export function isDismissed(offers: OffersRead, target: OfferTarget): boolean {
  return offers.ok && offerOfInterruption(offers.offers, target)?.state === 'dismissed';
}

function locked<T>(globalRoot: string, change: () => T): T {
  mkdirSync(dirname(offersPath(globalRoot)), { recursive: true });
  return withFileLockSync(`${offersPath(globalRoot)}.lock`, change, LOCK_OPTIONS);
}

/** The offers file as it is now, read under the lock. Throws when the file is unreadable: a change never overwrites it. */
function current(globalRoot: string): OffersFile {
  const read = readOffersFile(globalRoot);
  if (!read.ok) throw new Error(offersUnreadableMessage(globalRoot));
  return read.file;
}

/** Writes the file without the offers past the retention; the fields this code does not know are written as they were read. */
function save(globalRoot: string, file: OffersFile, nowMs: number): void {
  const kept = file.offers.filter((offer) => nowMs - Date.parse(offer.at) < RETENTION_MS);
  atomicWriteFileSync(offersPath(globalRoot), `${JSON.stringify({ ...file, schema_version: 1, offers: kept }, null, 2)}\n`);
}

/** The fields of an offer this code does not know. */
function unknownFieldsOf(offer: Offer): Record<string, unknown> {
  return Object.fromEntries(Object.entries(offer).filter(([key]) => !OFFER_FIELDS.has(key)));
}

/**
 * The file with `offer` in place of the offer of the same session. The fields this code does not know are kept from the offer it
 * replaces, so a rewrite does not drop them.
 */
function withOffer(file: OffersFile, offer: Offer): OffersFile {
  const replaced = file.offers.find((other) => other.session_id === offer.session_id);
  const others = file.offers.filter((other) => other.session_id !== offer.session_id);
  return { ...file, offers: [...others, replaced ? { ...unknownFieldsOf(replaced), ...offer } : offer] };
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
  | { outcome: 'held' | 'started' | 'settled' | 'changed' };

/**
 * Reserves the resume of one interruption for this process and returns the owner it wrote, which `settleOffer` needs to end the
 * reservation. `changed` when the session record in `omcRoot` no longer names the interruption of `target` (it changed after the
 * scan): nothing is written. `held` when a live reservation of it is held by another process; `started` when a resume of it has
 * already started (its owner ended it, and the record has not changed yet). With `auto`, an interruption already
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
    const file = current(globalRoot);
    const existing = file.offers.find((offer) => offer.session_id === target.sessionId);
    if (existing?.interruption === target.interruption) {
      if (options.auto && (existing.state === 'dismissed' || existing.state === 'failed')) return { outcome: 'settled' };
      if (isHeld(existing, nowMs, lookup)) return { outcome: existing.owner_pid === null ? 'started' : 'held' };
    }
    const owner: ReservationOwner = { pid: process.pid, start: ownStart(lookup) };
    const reserved = offerOf(target, 'reserved', nowMs, { owner_pid: owner.pid, owner_start: owner.start, reason: null });
    save(globalRoot, withOffer(file, reserved), nowMs);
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
    const file = current(globalRoot);
    const existing = file.offers.find((offer) => offer.session_id === target.sessionId);
    if (!isReservationOf(existing, target, owner)) return 'held';
    if (interruptionOf(omcRoot, target.sessionId) !== target.interruption) {
      save(globalRoot, { ...file, offers: file.offers.filter((offer) => offer !== existing) }, nowMs);
      return 'changed';
    }
    save(globalRoot, withOffer(file, { ...existing, at: new Date(nowMs).toISOString(), launching: true }), nowMs);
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
    const file = current(globalRoot);
    const existing = file.offers.find((offer) => offer.session_id === target.sessionId);
    if (!isReservationOf(existing, target, owner)) return;
    const ended = { owner_pid: null, owner_start: null, reason: failure };
    const state: OfferState = failure === null ? 'reserved' : 'failed';
    save(globalRoot, withOffer(file, offerOf(target, state, nowMs, ended)), nowMs);
  });
}

export interface DismissTarget extends OfferTarget {
  omcRoot: string;
}

export interface DismissResult {
  /** Interruptions a live reservation holds; left as they are. */
  held: string[];
  /** Interruptions whose resume already started (ended by its owner, the record not yet changed); left as they are. */
  started: string[];
  /** Sessions whose record no longer names the interruption of the scan; left untouched. */
  changed: string[];
}

/**
 * Dismisses interrupted sessions: they leave `list` and `auto` until their record changes. An interruption a live reservation holds is
 * left as it is, since another process is resuming it; one whose resume already started is left as it is too (`started`). A target
 * whose session record no longer names the interruption of the scan is left untouched, so a newer offer is neither replaced nor dropped.
 */
export function dismissOffers(globalRoot: string, targets: DismissTarget[], lookup: ProcessLookup, nowMs: number): DismissResult {
  return locked(globalRoot, () => {
    const owner = { owner_pid: null, owner_start: null, reason: null };
    let file: OffersFile | null = null;
    const held: string[] = [];
    const started: string[] = [];
    const changed: string[] = [];
    for (const target of targets) {
      if (interruptionOf(target.omcRoot, target.sessionId) !== target.interruption) {
        changed.push(target.sessionId);
        continue;
      }
      file ??= current(globalRoot);
      const existing = file.offers.find((offer) => offer.session_id === target.sessionId);
      if (existing?.interruption === target.interruption && isHeld(existing, nowMs, lookup)) {
        if (existing.owner_pid === null) started.push(target.sessionId);
        else held.push(target.sessionId);
        continue;
      }
      file = withOffer(file, offerOf(target, 'dismissed', nowMs, owner));
    }
    if (file !== null) save(globalRoot, file, nowMs);
    return { held, started, changed };
  });
}
