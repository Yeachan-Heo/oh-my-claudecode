import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { journalChanges } from '../../../scripts/lib/accounts-view.mjs';

// The HUD reads the pool journal from its end: a window of the last 256 KB of the current journal. The full read (the rotated file and the whole
// current file) runs only when the window cannot decide the change the HUD shows: the window holds no change of the session, or the change's bench
// may start before the window. What the HUD shows is the same either way.

const T0 = Date.parse('2026-12-16T10:00:00.000Z');

type Row = Record<string, unknown>;
const at = (ms: number) => new Date(ms).toISOString();
const move = (ms: number, session: string, from: string, to: string): Row => ({
  t: at(ms), session, from, to, model: null, reason: 'benched', reset: null, source: 'select',
});
const bench = (ms: number, account: string, reset: number): Row => ({
  t: at(ms), session: null, from: account, to: null, model: null, reason: 'retry_after', reset, source: 'bench',
});
// Rows of another session: they are the bulk of a busy journal, and they make the window smaller than the file.
const filler = (count: number, start: number): Row[] =>
  Array.from({ length: count }, (_, i) => move(start + i, 'other-session', 'x', 'y'));

describe('journalChanges: the HUD reads the journal from its end', () => {
  let dir: string;
  let n = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-hud-window-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // A fresh journal directory with the given rows (oldest first) in the current journal file.
  const journal = (rows: Row[], rotated: Row[] = []) => {
    n += 1;
    const sub = join(dir, `j${n}`);
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'journal.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    if (rotated.length > 0) writeFileSync(join(sub, 'journal.jsonl.1'), rotated.map((row) => `${JSON.stringify(row)}\n`).join(''));
    return sub;
  };

  it('a recent change whose bench is inside the window needs no full read', () => {
    const reset = T0 + 3_600_000;
    const sub = journal([
      ...filler(3000, T0 - 10_000_000),
      bench(T0, 'a', reset),
      move(T0 + 1, 's1', 'a', 'b'),
      ...filler(5, T0 + 2),
    ]);
    const read = journalChanges(sub, 's1');
    expect(read.fullRead).toBe(false);
    expect(read.changes).toEqual([
      { t: at(T0 + 1), from: 'a', to: 'b', reason: 'benched', cause: 'retry_after', reset },
    ]);
  });

  it('a session whose last change is older than the window still shows it: the full read runs', () => {
    const sub = journal([move(T0, 's1', 'a', 'b'), ...filler(3000, T0 + 10)]);
    const read = journalChanges(sub, 's1');
    expect(read.fullRead).toBe(true);
    expect(read.changes.map((change) => [change.from, change.to])).toEqual([['a', 'b']]);
  });

  it('a change whose bench starts before the window gets the same cause as the full read', () => {
    const reset = T0 + 10 * 86_400_000;
    const sub = journal([bench(T0, 'a', reset), ...filler(3000, T0 + 10), move(T0 + 100_000, 's1', 'a', 'b')]);
    const read = journalChanges(sub, 's1');
    expect(read.fullRead).toBe(true);
    expect(read.changes[0]).toMatchObject({ cause: 'retry_after', reset });
  });

  it('a rotated journal is read in full when the current file is the whole window', () => {
    const sub = journal([move(T0 + 1, 's1', 'a', 'b')], [bench(T0, 'a', T0 + 3_600_000)]);
    const read = journalChanges(sub, 's1');
    expect(read.fullRead).toBe(true);
    expect(read.changes[0]).toMatchObject({ cause: 'retry_after' });
  });

});
