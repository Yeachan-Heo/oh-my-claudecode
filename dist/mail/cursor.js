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
export const SEEN_LIMIT = 200;
/** The first poll of an account without a cursor and without the project's state file looks back this far, in minutes. */
export const FIRST_POLL_WINDOW_MINUTES = 60;
/**
 * Without a stored cursor, `notBeforeMs` is the lower bound of the first poll: mail sent before it is not delivered, and mail
 * with no readable date counts as old. The cursor then stands just below the oldest mail that is delivered, or on the newest
 * UID when none is. Without `notBeforeMs` a first poll delivers nothing.
 */
export function planPoll(envelopes, stored, notBeforeMs) {
    const newest = envelopes.reduce((value, envelope) => Math.max(value, envelope.id), 0);
    if (stored === undefined) {
        const young = envelopes
            .filter((envelope) => notBeforeMs !== undefined && envelope.sentMs !== undefined && envelope.sentMs >= notBeforeMs)
            .map((envelope) => envelope.id)
            .sort((a, b) => a - b);
        const fresh = [...new Set(young)];
        if (fresh.length === 0)
            return { base: { lastUid: newest }, fresh: [], renumbered: false };
        return { base: { lastUid: fresh[0] - 1 }, fresh, renumbered: false };
    }
    if (envelopes.length === 0)
        return { base: stored, fresh: [], renumbered: false };
    if (newest < stored.lastUid)
        return { base: { lastUid: newest }, fresh: [], renumbered: true };
    const fresh = envelopes
        .map((envelope) => envelope.id)
        .filter((uid) => uid > stored.lastUid)
        .sort((a, b) => a - b);
    return { base: stored, fresh: [...new Set(fresh)], renumbered: false };
}
export function cursorFile(stateDir, account) {
    return join(stateDir, `${account}.json`);
}
export function handledFile(stateDir, account) {
    return join(stateDir, 'handled', `${account}.json`);
}
export function pendingFile(stateDir, account) {
    return join(stateDir, 'pending', `${account}.json`);
}
export function leaseFile(stateDir, account) {
    return join(stateDir, `${account}.lease`);
}
export function readCursor(file) {
    let text;
    try {
        text = readFileSync(file, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    }
    const parsed = JSON.parse(text);
    if (!Number.isSafeInteger(parsed.lastUid) || (parsed.lastUid ?? -1) < 0) {
        throw new Error(`${file} has no valid lastUid`);
    }
    return { lastUid: parsed.lastUid };
}
export function writeCursor(file, cursor) {
    writeJsonFile(file, cursor);
}
/** Moves the cursor up to `lastUid`, never down: a write inside one numbering cannot move it back. */
export function raiseCursor(file, lastUid) {
    if ((readCursor(file)?.lastUid ?? -1) < lastUid)
        writeCursor(file, { lastUid });
}
/**
 * The cursor a poll starts from: the account's own cursor, or while that file does not exist yet, the lastId that the
 * project's old state file kept. The legacy value is read only in that case.
 */
export function startCursor(own, legacy) {
    if (own !== undefined)
        return own;
    const lastUid = legacy();
    return lastUid === undefined ? undefined : { lastUid };
}
/** Records a handled key as the newest one, within SEEN_LIMIT. */
export function recordHandled(file, key) {
    writeJsonFile(file, { seen: markSeen(readHandled(file), key) });
}
export function readHandled(file) {
    let text;
    try {
        text = readFileSync(file, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw error;
    }
    const parsed = JSON.parse(text);
    return Array.isArray(parsed.seen) ? parsed.seen.filter((key) => typeof key === 'string') : [];
}
/** Reads `pending/<account>.json`. A missing or malformed file gives no entry, and an entry that is not well formed is skipped. */
export function readPending(file) {
    let text;
    try {
        text = readFileSync(file, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return [];
    }
    const entries = parsed?.pending;
    if (!Array.isArray(entries))
        return [];
    return entries.flatMap((entry) => {
        const mail = pendingMailOf(entry);
        return mail === undefined ? [] : [mail];
    });
}
export function writePending(file, entries) {
    writeJsonFile(file, { pending: entries });
}
function pendingMailOf(value) {
    const record = value;
    if (typeof record !== 'object' || record === null)
        return undefined;
    const { id, acceptedMs, poll, push } = record;
    if (typeof id !== 'string' || id === '' || typeof acceptedMs !== 'number' || !Number.isSafeInteger(acceptedMs))
        return undefined;
    if (push !== undefined) {
        const pushed = pendingPushOf(push);
        return pushed === undefined ? undefined : { id, acceptedMs, push: pushed };
    }
    const polled = poll;
    if (typeof polled !== 'object' || polled === null)
        return undefined;
    if (!Number.isSafeInteger(polled.uid) || polled.uid < 1 || typeof polled.hasAttachment !== 'boolean')
        return undefined;
    return { id, acceptedMs, poll: { uid: polled.uid, hasAttachment: polled.hasAttachment } };
}
function pendingPushOf(value) {
    const record = value;
    if (typeof record !== 'object' || record === null)
        return undefined;
    const { id, from, subject, body, raw } = record;
    if (typeof id !== 'string' || typeof from !== 'string')
        return undefined;
    if ([subject, body, raw].some((field) => field !== undefined && typeof field !== 'string'))
        return undefined;
    return { id, from, subject: subject, body: body, raw: raw };
}
/** The handled keys with `key` moved to the newest end and the list cut to SEEN_LIMIT. */
export function markSeen(seen, key) {
    return [...seen.filter((existing) => existing !== key), key].slice(-SEEN_LIMIT);
}
/** Writes a JSON file with mode 0600 through a staged file, so a crash never leaves half a file. */
export function writeJsonFile(file, value) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // The staged name carries the pid: sessions on one account write the same file, and a shared name would collide.
    const staged = `${file}.${process.pid}.tmp`;
    writeFileSync(staged, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(staged, file);
}
