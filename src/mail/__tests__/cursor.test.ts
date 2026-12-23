import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailEnvelope } from '../../mcp/sources/email-message.js';
import { markSeen, planPoll, raiseCursor, readCursor, readHandled, SEEN_LIMIT, writeCursor, writeJsonFile } from '../cursor.js';

function envelope(id: number): EmailEnvelope {
  return { id, from: undefined, subject: '', hasAttachment: false };
}

describe('cursor writes within one numbering', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-cursor-raise-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('raiseCursor moves the cursor up and never down', () => {
    const file = join(dir, 'account.json');
    raiseCursor(file, 5);
    expect(readCursor(file)).toEqual({ lastUid: 5 });
    raiseCursor(file, 3);
    expect(readCursor(file)).toEqual({ lastUid: 5 });
    raiseCursor(file, 8);
    expect(readCursor(file)).toEqual({ lastUid: 8 });
  });

  it('stages a write under a name of its own, so another writer staging the same file does not block it', () => {
    const file = join(dir, 'account.json');
    mkdirSync(`${file}.tmp`);
    writeCursor(file, { lastUid: 4 });
    expect(readCursor(file)).toEqual({ lastUid: 4 });
  });
});

describe('planPoll', () => {
  const dated = (id: number, sentMs: number | undefined): EmailEnvelope => ({
    id,
    from: undefined,
    subject: '',
    hasAttachment: false,
    sentMs,
  });

  it('on a first poll without a cursor delivers only mail sent after the bound, and the cursor stands below it', () => {
    const plan = planPoll([dated(1, 100), dated(2, 500), dated(3, 600), dated(4, undefined)], undefined, 400);
    expect(plan).toEqual({ base: { lastUid: 1 }, fresh: [2, 3], renumbered: false });
  });

  it('on a first poll with no mail inside the bound the cursor goes to the newest UID', () => {
    const plan = planPoll([dated(1, 100), dated(2, 200)], undefined, 400);
    expect(plan).toEqual({ base: { lastUid: 2 }, fresh: [], renumbered: false });
  });

  it('a first poll without a bound delivers nothing even when the mail has dates', () => {
    const plan = planPoll([dated(1, 500), dated(2, 600)], undefined);
    expect(plan).toEqual({ base: { lastUid: 2 }, fresh: [], renumbered: false });
  });

  it('sets the cursor to the current end on the first poll and delivers nothing', () => {
    const plan = planPoll([envelope(1), envelope(2), envelope(3)], undefined);
    expect(plan).toEqual({ base: { lastUid: 3 }, fresh: [], renumbered: false });
  });

  it('returns only the UIDs above the cursor, oldest first', () => {
    const plan = planPoll([envelope(5), envelope(2), envelope(4), envelope(3)], { lastUid: 3 });
    expect(plan.fresh).toEqual([4, 5]);
    expect(plan.renumbered).toBe(false);
  });

  it('moves the cursor down without delivering when the newest UID is below it', () => {
    const plan = planPoll([envelope(1), envelope(2)], { lastUid: 7 });
    expect(plan).toEqual({ base: { lastUid: 2 }, fresh: [], renumbered: true });
  });

  it('changes nothing for an empty list', () => {
    const plan = planPoll([], { lastUid: 7 });
    expect(plan).toEqual({ base: { lastUid: 7 }, fresh: [], renumbered: false });
  });

  it('does not return a UID again once the cursor has moved past it', () => {
    const first = planPoll([envelope(4)], { lastUid: 3 });
    expect(first.fresh).toEqual([4]);
    expect(planPoll([envelope(4)], { lastUid: 4 }).fresh).toEqual([]);
  });

  it('delivers the next mail above the new cursor after a renumbering', () => {
    const reset = planPoll([envelope(1), envelope(2)], { lastUid: 7 });
    expect(planPoll([envelope(1), envelope(2), envelope(3)], reset.base).fresh).toEqual([3]);
  });
});

describe('handled keys', () => {
  it('keeps only the newest SEEN_LIMIT keys, and a repeated key moves to the newest end', () => {
    let seen: string[] = [];
    for (let index = 1; index <= SEEN_LIMIT + 5; index += 1) seen = markSeen(seen, `k${index}`);
    expect(seen).toHaveLength(SEEN_LIMIT);
    expect(seen[seen.length - 1]).toBe(`k${SEEN_LIMIT + 5}`);
    seen = markSeen(seen, 'k6');
    expect(seen).toHaveLength(SEEN_LIMIT);
    expect(seen[seen.length - 1]).toBe('k6');
  });
});

describe('state files', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-cursor-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips the cursor and writes it with mode 0600', () => {
    const file = join(dir, 'mail', 'agent@example.com.json');
    writeCursor(file, { lastUid: 9 });
    expect(readCursor(file)).toEqual({ lastUid: 9 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('returns undefined when there is no cursor file yet', () => {
    expect(readCursor(join(dir, 'missing.json'))).toBeUndefined();
  });

  it('refuses a cursor file without a usable lastUid', () => {
    const file = join(dir, 'bad.json');
    writeFileSync(file, JSON.stringify({ lastUid: -1 }));
    expect(() => readCursor(file)).toThrow(/lastUid/);
  });

  it('reads the handled keys, and none when the file is missing', () => {
    const file = join(dir, 'handled', 'agent@example.com.json');
    expect(readHandled(file)).toEqual([]);
    writeJsonFile(file, { seen: ['mid:<a@x>', 'mail:agent@example.com:push:g-1'] });
    expect(readHandled(file)).toEqual(['mid:<a@x>', 'mail:agent@example.com:push:g-1']);
  });
});
