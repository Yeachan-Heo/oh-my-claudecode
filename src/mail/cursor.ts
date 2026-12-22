/**
 * The per-account state of the mail trigger, under the state directory:
 * - `<account>.json` is the cursor of the account, shared by the normal path of the mailbox source and the trigger: the highest UID handled. himalaya does not print UIDVALIDITY, so a renumbered mailbox
 *   shows as a list whose newest UID is below the cursor. The cursor then moves to the current end without delivering
 *   anything, so an old mailbox is never replayed. An empty list changes nothing.
 * - `handled/<account>.json` holds the keys of the mail already handled, shared by the poll and the push route: the
 *   Message-ID (`mid:<id>`), or the push key for a push without one. Newest last, at most SEEN_LIMIT keys.
 * - `<account>.lease` is the poll lease of the account (channel-lease.ts). Only its holder lists the mailbox and moves
 *   the cursor, so two sessions on one account never hand over the same mail.
 * - `claims/<account>.json` holds the claims of the mail that is queued or running and not yet committed (see MailClaim).
 *   A claim expires CLAIM_TTL_MS after its last refresh, so a claim left by a dead session is released in time.
 * The files are written through a staged file, mode 0600.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EmailEnvelope } from '../mcp/sources/email-message.js';

export const SEEN_LIMIT = 200;

export interface MailCursor {
  /** Highest UID handled. */
  lastUid: number;
}

export interface PollPlan {
  /** The cursor before the fresh mail is handled. Differs from the stored one after a first poll or a reset. */
  base: MailCursor;
  /** UIDs above the cursor, oldest first. */
  fresh: number[];
  /** True when the newest UID fell below the stored cursor and the cursor was moved down without delivering. */
  renumbered: boolean;
}

/** The first poll of an account without a cursor and without the project's state file looks back this far, in minutes. */
export const FIRST_POLL_WINDOW_MINUTES = 60;

/**
 * Without a stored cursor, `notBeforeMs` is the lower bound of the first poll: mail sent before it is not delivered, and mail
 * with no readable date counts as old. The cursor then stands just below the oldest mail that is delivered, or on the newest
 * UID when none is. Without `notBeforeMs` a first poll delivers nothing.
 */
export function planPoll(envelopes: readonly EmailEnvelope[], stored: MailCursor | undefined, notBeforeMs?: number): PollPlan {
  const newest = envelopes.reduce((value, envelope) => Math.max(value, envelope.id), 0);
  if (stored === undefined) {
    const young = envelopes
      .filter((envelope) => notBeforeMs !== undefined && envelope.sentMs !== undefined && envelope.sentMs >= notBeforeMs)
      .map((envelope) => envelope.id)
      .sort((a, b) => a - b);
    const fresh = [...new Set(young)];
    if (fresh.length === 0) return { base: { lastUid: newest }, fresh: [], renumbered: false };
    return { base: { lastUid: fresh[0] - 1 }, fresh, renumbered: false };
  }
  if (envelopes.length === 0) return { base: stored, fresh: [], renumbered: false };
  if (newest < stored.lastUid) return { base: { lastUid: newest }, fresh: [], renumbered: true };
  const fresh = envelopes
    .map((envelope) => envelope.id)
    .filter((uid) => uid > stored.lastUid)
    .sort((a, b) => a - b);
  return { base: stored, fresh: [...new Set(fresh)], renumbered: false };
}

export function cursorFile(stateDir: string, account: string): string {
  return join(stateDir, `${account}.json`);
}

export function handledFile(stateDir: string, account: string): string {
  return join(stateDir, 'handled', `${account}.json`);
}

export function leaseFile(stateDir: string, account: string): string {
  return join(stateDir, `${account}.lease`);
}

/** A mail that a poll or a push holds from the moment its job is queued until the job commits. */
export interface MailClaim {
  /** UID of a polled mail. Absent for a push. */
  uid?: number;
  uidValidity?: number;
  /** Message-ID of the mail, when it is known. */
  messageId?: string;
  /** Pid of the session that holds the claim. Only that session refreshes it. */
  owner: number;
  refreshedAt: number;
}

/** A claim lives this long after its last refresh: longer than the longest run (10 minutes), with a margin for queued mail. */
export const CLAIM_TTL_MS = 20 * 60_000;
/** How often a session refreshes its own claims while its queue has work. */
export const CLAIM_REFRESH_MS = 60_000;

export function claimsFile(stateDir: string, account: string): string {
  return join(stateDir, 'claims', `${account}.json`);
}

export function readClaims(file: string): MailClaim[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(text) as { claims?: unknown };
  if (!Array.isArray(parsed.claims)) return [];
  return parsed.claims.filter(
    (claim): claim is MailClaim =>
      typeof claim === 'object' &&
      claim !== null &&
      typeof (claim as MailClaim).owner === 'number' &&
      typeof (claim as MailClaim).refreshedAt === 'number',
  );
}

/** Writes the claims that are still alive at `now`. */
export function writeClaims(file: string, claims: readonly MailClaim[], now: number): void {
  writeJsonFile(file, { claims: claims.filter((claim) => now - claim.refreshedAt < CLAIM_TTL_MS) });
}

/** True when a live claim holds the mail with this UID (in this UIDVALIDITY) or with this Message-ID. */
export function isClaimed(
  claims: readonly MailClaim[],
  mail: { uid?: number; uidValidity?: number; messageId?: string },
  now: number,
): boolean {
  return claims.some(
    (claim) =>
      now - claim.refreshedAt < CLAIM_TTL_MS &&
      ((mail.uid !== undefined &&
        claim.uid === mail.uid &&
        (claim.uidValidity ?? null) === (mail.uidValidity ?? null)) ||
        (mail.messageId !== undefined && claim.messageId === mail.messageId)),
  );
}

export function readCursor(file: string): MailCursor | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<MailCursor>;
  if (!Number.isSafeInteger(parsed.lastUid) || (parsed.lastUid ?? -1) < 0) {
    throw new Error(`${file} has no valid lastUid`);
  }
  return { lastUid: parsed.lastUid as number };
}

export function writeCursor(file: string, cursor: MailCursor): void {
  writeJsonFile(file, cursor);
}

/** Moves the cursor up to `lastUid`, never down: a write inside one numbering cannot move it back. */
export function raiseCursor(file: string, lastUid: number): void {
  if ((readCursor(file)?.lastUid ?? -1) < lastUid) writeCursor(file, { lastUid });
}

/**
 * The cursor a poll starts from: the account's own cursor, or while that file does not exist yet, the lastId that the
 * project's old state file kept. The legacy value is read only in that case.
 */
export function startCursor(own: MailCursor | undefined, legacy: () => number | undefined): MailCursor | undefined {
  if (own !== undefined) return own;
  const lastUid = legacy();
  return lastUid === undefined ? undefined : { lastUid };
}

/** Records a handled key as the newest one, within SEEN_LIMIT. */
export function recordHandled(file: string, key: string): void {
  writeJsonFile(file, { seen: markSeen(readHandled(file), key) });
}

export function readHandled(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(text) as { seen?: unknown };
  return Array.isArray(parsed.seen) ? parsed.seen.filter((key): key is string => typeof key === 'string') : [];
}

/** The handled keys with `key` moved to the newest end and the list cut to SEEN_LIMIT. */
export function markSeen(seen: readonly string[], key: string): string[] {
  return [...seen.filter((existing) => existing !== key), key].slice(-SEEN_LIMIT);
}

/** Writes a JSON file with mode 0600 through a staged file, so a crash never leaves half a file. */
export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // The staged name carries the pid: sessions on one account write the same file, and a shared name would collide.
  const staged = `${file}.${process.pid}.tmp`;
  writeFileSync(staged, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(staged, file);
}
