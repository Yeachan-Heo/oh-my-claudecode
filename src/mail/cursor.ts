/**
 * The per-account cursor of the mail trigger. It holds the UIDVALIDITY of the mailbox, the highest UID handled and the
 * keys of the latest handled mail. A change of UIDVALIDITY means the UIDs were renumbered: the cursor then moves to the
 * current end without delivering anything, so an old mailbox is never replayed. The file is per account, mode 0600.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EmailEnvelope } from '../mcp/sources/email-message.js';

export const SEEN_LIMIT = 200;

export interface MailCursor {
  uidValidity: number;
  /** Highest UID handled in this UIDVALIDITY. */
  lastUid: number;
  /** Keys of the latest handled mail, newest last. Keeps a repeated mail from running twice. */
  seen: string[];
  /**
   * Admitted mail that the channel gate refused. The cursor moves past it, so later mail is not held back, and each poll
   * retries it until it is delivered or it ages out. Absent when empty.
   */
  deferred?: DeferredMail[];
}

export interface DeferredMail {
  uid: number;
  key: string;
  /** When the gate first refused the mail, in epoch milliseconds. */
  since: number;
}

export interface FreshMail {
  uid: number;
  key: string;
  envelope: EmailEnvelope;
}

export interface PollPlan {
  /** The cursor before the fresh mail is handled. Differs from the stored one after a first poll or a reset. */
  base: MailCursor;
  /** Mail above the cursor that is not yet handled, oldest first. */
  fresh: FreshMail[];
}

/** The dedupe key of one mail: `mail:<account>:<uidvalidity>:<uid>`. */
export function mailKey(account: string, uidValidity: number, uid: number): string {
  return `mail:${account}:${uidValidity}:${uid}`;
}

export function planPoll(envelopes: readonly EmailEnvelope[], stored: MailCursor | undefined, account: string): PollPlan {
  const uidValidity = envelopes.reduce((value, envelope) => Math.max(value, envelope.uidValidity ?? 0), 0);
  const newest = envelopes.reduce((value, envelope) => Math.max(value, envelope.id), 0);
  // An empty listing names no UIDVALIDITY, so it says nothing about a change.
  if (stored !== undefined && envelopes.length === 0) return { base: stored, fresh: [] };
  // A first poll of an empty mailbox stores 0 and 0; the first mail then names the UIDVALIDITY and is new.
  const wasEmpty = stored?.uidValidity === 0 && stored.lastUid === 0;
  if (stored === undefined || (stored.uidValidity !== uidValidity && !wasEmpty)) {
    return { base: { uidValidity, lastUid: newest, seen: [] }, fresh: [] };
  }
  const base = stored.uidValidity === uidValidity ? stored : { ...stored, uidValidity };
  const { lastUid, seen } = base;
  const fresh = envelopes
    .filter((envelope) => envelope.id > lastUid)
    .map((envelope) => ({ uid: envelope.id, key: mailKey(account, uidValidity, envelope.id), envelope }))
    .filter((item) => !seen.includes(item.key))
    .sort((a, b) => a.uid - b.uid);
  return { base, fresh };
}

/** The cursor after one mail is handled. A key without a UID (a push delivery) moves the seen list only. */
export function markHandled(cursor: MailCursor, item: { key: string; uid?: number }): MailCursor {
  const seen = [...cursor.seen, item.key].slice(-SEEN_LIMIT);
  return { ...cursor, lastUid: Math.max(cursor.lastUid, item.uid ?? 0), seen };
}

export function cursorFile(stateDir: string, account: string): string {
  return join(stateDir, `${account}.json`);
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
  if (!Number.isSafeInteger(parsed.uidValidity) || !Number.isSafeInteger(parsed.lastUid) || (parsed.lastUid ?? -1) < 0) {
    throw new Error(`${file} has no valid lastUid`);
  }
  const seen = Array.isArray(parsed.seen) ? parsed.seen.filter((key): key is string => typeof key === 'string') : [];
  const deferred = Array.isArray(parsed.deferred)
    ? parsed.deferred.filter(
        (item): item is DeferredMail =>
          Number.isSafeInteger(item?.uid) && typeof item?.key === 'string' && Number.isFinite(item?.since),
      )
    : [];
  return {
    uidValidity: parsed.uidValidity as number,
    lastUid: parsed.lastUid as number,
    seen,
    ...(deferred.length > 0 ? { deferred } : {}),
  };
}

export function writeCursor(file: string, cursor: MailCursor): void {
  writeJsonFile(file, cursor);
}

/** Writes a JSON file with mode 0600 through a staged file, so a crash never leaves half a file. */
export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const staged = `${file}.tmp`;
  writeFileSync(staged, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(staged, file);
}
