/**
 * The read side of the offers of `omc recover`: <globalRoot>/recover/offers.json, where the operator's dismissed interruptions are kept.
 * Plain checks without zod, so the stale-run hook can read the file from the built product without node_modules. offers.ts (the writer)
 * reads the file with these same checks, so both sides refuse the same files.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

export type OffersRead = { ok: true; offers: Offer[] } | { ok: false };

/** The offers file: its offers, and the fields this code does not know. */
export type OffersFile = { schema_version: 1; offers: Offer[]; [field: string]: unknown };

/** The offers file as it is on disk; `ok: false` when it cannot be read or does not match the format. */
export type OffersFileRead = { ok: true; file: OffersFile } | { ok: false };

/** The fields an offer has in this code; any other field of an offer is one it does not know. */
export const OFFER_FIELDS: ReadonlySet<string> = new Set([
  'session_id',
  'interruption',
  'state',
  'at',
  'owner_pid',
  'owner_start',
  'reason',
  'launching',
]);

const OFFER_STATES: readonly string[] = ['dismissed', 'reserved', 'failed'];

export function offersPath(globalRoot: string): string {
  return join(globalRoot, 'recover', 'offers.json');
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Whether `value` is an offer of this code. Fields it does not know are allowed; the fields it has are checked as the writer writes them. */
function isOffer(value: unknown): value is Offer {
  const offer = asObject(value);
  return offer !== undefined
    && typeof offer.session_id === 'string'
    && typeof offer.interruption === 'string'
    && typeof offer.state === 'string'
    && OFFER_STATES.includes(offer.state)
    && typeof offer.at === 'string'
    && !Number.isNaN(Date.parse(offer.at))
    && (offer.owner_pid === null || typeof offer.owner_pid === 'number')
    && (offer.owner_start === null || typeof offer.owner_start === 'string')
    && (offer.reason === null || typeof offer.reason === 'string')
    && (offer.launching === undefined || offer.launching === true);
}

function isOffersFile(value: unknown): value is OffersFile {
  const file = asObject(value);
  return file !== undefined && file.schema_version === 1 && Array.isArray(file.offers) && file.offers.every(isOffer);
}

/** The offers file as it is on disk; an empty one only when it is missing (ENOENT). Any other read failure or a bad format is `ok: false`. */
export function readOffersFile(globalRoot: string): OffersFileRead {
  let raw: string;
  try {
    raw = readFileSync(offersPath(globalRoot), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, file: { schema_version: 1, offers: [] } };
    // Any other read failure leaves the existing store unreadable rather than reporting it empty: a write must not overwrite it.
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isOffersFile(parsed)) return { ok: true, file: parsed };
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
