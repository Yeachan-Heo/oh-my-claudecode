/**
 * The per-account state of the mail trigger, under the state directory:
 * - `<account>.json` is the cursor of the account, shared by the normal path of the mailbox source and the trigger: the highest UID handled. himalaya does not print UIDVALIDITY, so a renumbered mailbox
 *   shows as a list whose newest UID is below the cursor. The cursor then moves to the current end without delivering
 *   anything, so an old mailbox is never replayed. An empty list changes nothing.
 * - `handled/<account>.json` holds the keys of the mail already handled, shared by the poll and the push route: the
 *   Message-ID (`mid:<id>`), or the push key for a push without one. Newest last, at most SEEN_LIMIT keys.
 * - `pending/<account>.json` holds the mail that waits for its delivery: a polled mail that the channel gate refused, and
 *   a pushed mail from its acceptance until it is delivered or dropped. Only the holder of the lease writes it.
 * - `<account>.lease` is the poll lease of the account (channel-lease.ts). Only its holder lists the mailbox and moves
 *   the cursor, so two sessions on one account never hand over the same mail.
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

export function pendingFile(stateDir: string, account: string): string {
  return join(stateDir, 'pending', `${account}.json`);
}

/** A pushed message as the relay posted it. Without `raw` the mail is built from the other fields. */
export interface PendingPush {
  id: string;
  from: string;
  subject: string | undefined;
  body: string | undefined;
  raw: string | undefined;
}

/** A mail that waits for its delivery: the job id, the time it was accepted, and the mail itself. */
export interface PendingMail {
  /** The job id: `uid:<n>` for a polled mail, the dedupe key for a pushed mail. */
  id: string;
  /** Epoch ms when the mail was accepted. Its admission is judged at this time. */
  acceptedMs: number;
  /** A polled mail: its UID, and whether the listing showed an attachment. */
  poll?: { uid: number; hasAttachment: boolean };
  /** A pushed mail. */
  push?: PendingPush;
}

export function leaseFile(stateDir: string, account: string): string {
  return join(stateDir, `${account}.lease`);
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

/** Reads `pending/<account>.json`. A missing or malformed file gives no entry, and an entry that is not well formed is skipped. */
export function readPending(file: string): PendingMail[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const entries = (parsed as { pending?: unknown } | null)?.pending;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown) => {
    const mail = pendingMailOf(entry);
    return mail === undefined ? [] : [mail];
  });
}

export function writePending(file: string, entries: readonly PendingMail[]): void {
  writeJsonFile(file, { pending: entries });
}

function pendingMailOf(value: unknown): PendingMail | undefined {
  const record = value as Record<string, unknown> | null;
  if (typeof record !== 'object' || record === null) return undefined;
  const { id, acceptedMs, poll, push } = record;
  if (typeof id !== 'string' || id === '' || typeof acceptedMs !== 'number' || !Number.isSafeInteger(acceptedMs)) return undefined;
  if (push !== undefined) {
    const pushed = pendingPushOf(push);
    return pushed === undefined ? undefined : { id, acceptedMs, push: pushed };
  }
  const polled = poll as { uid?: unknown; hasAttachment?: unknown } | null | undefined;
  if (typeof polled !== 'object' || polled === null) return undefined;
  if (!Number.isSafeInteger(polled.uid) || (polled.uid as number) < 1 || typeof polled.hasAttachment !== 'boolean') return undefined;
  return { id, acceptedMs, poll: { uid: polled.uid as number, hasAttachment: polled.hasAttachment } };
}

function pendingPushOf(value: unknown): PendingPush | undefined {
  const record = value as Record<string, unknown> | null;
  if (typeof record !== 'object' || record === null) return undefined;
  const { id, from, subject, body, raw } = record;
  if (typeof id !== 'string' || typeof from !== 'string') return undefined;
  if ([subject, body, raw].some((field) => field !== undefined && typeof field !== 'string')) return undefined;
  return { id, from, subject: subject as string | undefined, body: body as string | undefined, raw: raw as string | undefined };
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
