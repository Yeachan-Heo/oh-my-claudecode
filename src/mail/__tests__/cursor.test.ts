import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailEnvelope } from '../../mcp/sources/email-message.js';
import { markHandled, mailKey, planPoll, readCursor, SEEN_LIMIT, writeCursor, type MailCursor } from '../cursor.js';

const ACCOUNT = 'agent@example.com';

function envelope(id: number, uidValidity = 7): EmailEnvelope {
  return { id, from: undefined, subject: '', hasAttachment: false, uidValidity };
}

describe('planPoll', () => {
  it('sets the cursor to the current end on the first poll and delivers nothing', () => {
    const plan = planPoll([envelope(1), envelope(2), envelope(3)], undefined, ACCOUNT);
    expect(plan.fresh).toEqual([]);
    expect(plan.base).toEqual({ uidValidity: 7, lastUid: 3, seen: [] });
  });

  it('resets the cursor to the current end when UIDVALIDITY changed, without backfill', () => {
    const stored: MailCursor = { uidValidity: 7, lastUid: 3, seen: [] };
    const plan = planPoll([envelope(10, 8), envelope(11, 8)], stored, ACCOUNT);
    expect(plan.fresh).toEqual([]);
    expect(plan.base).toEqual({ uidValidity: 8, lastUid: 11, seen: [] });
  });

  it('keeps the cursor and its deferred mail when the listing is empty, then delivers the next mail', () => {
    const stored: MailCursor = { uidValidity: 7, lastUid: 3, seen: [], deferred: [{ uid: 3, key: 'k3', since: 1 }] };
    const empty = planPoll([], stored, ACCOUNT);
    expect(empty.base).toBe(stored);
    expect(empty.fresh).toEqual([]);
    expect(planPoll([envelope(4)], empty.base, ACCOUNT).fresh.map((item) => item.uid)).toEqual([4]);
  });

  it('delivers the first mail of a mailbox that was empty on the first poll', () => {
    const first = planPoll([], undefined, ACCOUNT);
    expect(first.base).toEqual({ uidValidity: 0, lastUid: 0, seen: [] });
    const next = planPoll([envelope(1)], first.base, ACCOUNT);
    expect(next.base).toEqual({ uidValidity: 7, lastUid: 0, seen: [] });
    expect(next.fresh.map((item) => item.key)).toEqual([mailKey(ACCOUNT, 7, 1)]);
  });

  it('returns only the envelopes above the cursor, oldest first', () => {
    const stored: MailCursor = { uidValidity: 7, lastUid: 3, seen: [] };
    const plan = planPoll([envelope(5), envelope(2), envelope(4), envelope(3)], stored, ACCOUNT);
    expect(plan.fresh.map((item) => item.uid)).toEqual([4, 5]);
    expect(plan.fresh[0].key).toBe('mail:agent@example.com:7:4');
  });

  it('does not deliver the same UID twice across polls', () => {
    const stored: MailCursor = { uidValidity: 7, lastUid: 3, seen: [] };
    const first = planPoll([envelope(4)], stored, ACCOUNT);
    const handled = markHandled(first.base, first.fresh[0]);
    const second = planPoll([envelope(4)], handled, ACCOUNT);
    expect(second.fresh).toEqual([]);
  });

  it('skips a key that is already in the seen list even above the cursor', () => {
    const stored: MailCursor = { uidValidity: 7, lastUid: 3, seen: ['mail:agent@example.com:7:4'] };
    expect(planPoll([envelope(4)], stored, ACCOUNT).fresh).toEqual([]);
  });
});

describe('markHandled', () => {
  it('moves the cursor and records the key, keeping only the newest keys', () => {
    let cursor: MailCursor = { uidValidity: 7, lastUid: 0, seen: [] };
    for (let uid = 1; uid <= SEEN_LIMIT + 5; uid += 1) {
      cursor = markHandled(cursor, { uid, key: mailKey(ACCOUNT, 7, uid) });
    }
    expect(cursor.lastUid).toBe(SEEN_LIMIT + 5);
    expect(cursor.seen).toHaveLength(SEEN_LIMIT);
    expect(cursor.seen[cursor.seen.length - 1]).toBe(mailKey(ACCOUNT, 7, SEEN_LIMIT + 5));
  });
});

describe('cursor file', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-cursor-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips the cursor and writes it with mode 0600', () => {
    const file = join(dir, 'mail', `${ACCOUNT}.json`);
    const cursor: MailCursor = { uidValidity: 7, lastUid: 9, seen: ['mail:agent@example.com:7:9'] };
    writeCursor(file, cursor);
    expect(readCursor(file)).toEqual(cursor);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('returns undefined when there is no file yet', () => {
    expect(readCursor(join(dir, 'missing.json'))).toBeUndefined();
  });

  it('refuses a file without a usable lastUid', () => {
    const file = join(dir, 'bad.json');
    writeFileSync(file, JSON.stringify({ uidValidity: 7, lastUid: -1, seen: [] }));
    expect(() => readCursor(file)).toThrow(/lastUid/);
    expect(readFileSync(file, 'utf8')).toContain('lastUid');
  });
});
