import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_JSONL_LINE_BYTES,
  type MemoryEntry,
  type MemoryOrigin,
  formatMemoryJsonl,
  parseMemoryJsonl,
  planMemoryImport,
  readMemoryJsonl,
  writeMemoryJsonl,
} from '../jsonl.js';

const owner = (overrides: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: 'use-postgres',
  origin: 'owner',
  title: 'Use Postgres',
  body: 'We use Postgres 16.',
  category: 'decision',
  created: '2026-03-02',
  valid_from: '2026-03-01',
  tags: ['db'],
  recall: true,
  recall_summary: 'Postgres 16',
  ...overrides,
});

/** A native line: the version is set first and the fields follow. */
const nativeLine = (fields: Record<string, unknown>): string => JSON.stringify({ v: 1, ...fields });

const validA = nativeLine({ id: 'a', origin: 'owner', title: 'A', body: 'first entry' });
const validB = nativeLine({ id: 'b', origin: 'team', title: 'B', body: 'second entry' });

describe('memory JSONL file', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-jsonl-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes one line per entry with the version first, and reads the same entries back', () => {
    const entries = [owner(), owner({ id: 'b', body: 'second', recall: undefined, recall_summary: undefined })];
    const file = join(dir, 'memory', 'entries.jsonl');
    writeMemoryJsonl(file, entries);

    const text = formatMemoryJsonl(entries);
    expect(text.split('\n').filter((line) => line !== '')).toHaveLength(2);
    expect(text.startsWith('{"v":1,"id":"use-postgres","origin":"owner","title":"Use Postgres"')).toBe(true);
    expect(readMemoryJsonl(file)).toEqual({ entries, bad: [] });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('a missing file has no entries and no bad lines', () => {
    expect(readMemoryJsonl(join(dir, 'missing.jsonl'))).toEqual({ entries: [], bad: [] });
  });

  it('a broken line is reported with its number, and the other lines still load', () => {
    const text = [validA, '{"v":1,"id":"torn",', validB].join('\n');
    const read = parseMemoryJsonl(text);
    expect(read.entries.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(read.bad).toEqual([{ line: 2, reason: 'not valid JSON' }]);
  });

  it('a line longer than the limit is refused without being parsed, and the next line still loads', () => {
    const long = nativeLine({ id: 'big', origin: 'owner', title: 'Big', body: 'x'.repeat(MAX_JSONL_LINE_BYTES) });
    const read = parseMemoryJsonl([validA, long, validB].join('\n'));
    expect(read.entries.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(read.bad).toEqual([{ line: 2, reason: `longer than ${MAX_JSONL_LINE_BYTES} bytes` }]);
  });

  it('a line just under the limit loads', () => {
    const near = nativeLine({ id: 'near', origin: 'owner', title: 'Near', body: 'x'.repeat(MAX_JSONL_LINE_BYTES - 200) });
    expect(Buffer.byteLength(near, 'utf8')).toBeLessThanOrEqual(MAX_JSONL_LINE_BYTES);
    const read = parseMemoryJsonl(near);
    expect(read.bad).toEqual([]);
    expect(read.entries.map((entry) => entry.id)).toEqual(['near']);
  });

  it('CRLF line ends load, and a broken CRLF line keeps its own number', () => {
    const clean = parseMemoryJsonl(`${validA}\r\n${validB}\r\n\r\n`);
    expect(clean.bad).toEqual([]);
    expect(clean.entries.map((entry) => entry.id)).toEqual(['a', 'b']);

    const broken = parseMemoryJsonl(`${validA}\r\n{oops\r\n${validB}\r\n`);
    expect(broken.entries.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(broken.bad).toEqual([{ line: 2, reason: 'not valid JSON' }]);
  });

  it('a leading byte order mark is skipped, and the first line still loads', () => {
    const read = parseMemoryJsonl(`\uFEFF${validA}\r\n${validB}`);
    expect(read.bad).toEqual([]);
    expect(read.entries.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('a line that is not valid UTF-8 is reported with its number, and the other lines still load', () => {
    const broken = Buffer.concat([
      Buffer.from(`${validA}\n{"v":1,"id":"c","origin":"owner","title":"C","body":"`, 'utf8'),
      Buffer.from([0xb3]),
      Buffer.from('"}\n', 'utf8'),
      Buffer.from(validB, 'utf8'),
    ]);
    const read = parseMemoryJsonl(broken);
    expect(read.entries.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(read.bad).toEqual([{ line: 2, reason: 'not valid UTF-8' }]);
  });

  it('an unknown format version is refused and reported', () => {
    const read = parseMemoryJsonl('{"v":2,"id":"a","origin":"owner","title":"A","body":"B"}');
    expect(read.entries).toEqual([]);
    expect(read.bad).toEqual([{ line: 1, reason: 'unknown format version 2' }]);
  });

  it('a native line with an unknown field, a bad date or no origin is refused with the reason', () => {
    const read = parseMemoryJsonl(
      [
        nativeLine({ id: 'a', origin: 'owner', title: 'A', body: 'B', colour: 'red' }),
        nativeLine({ id: 'b', origin: 'owner', title: 'B', body: 'C', created: '2026-02-30' }),
        nativeLine({ id: 'c', title: 'C', body: 'D' }),
      ].join('\n'),
    );
    expect(read.entries).toEqual([]);
    expect(read.bad).toEqual([
      { line: 1, reason: 'unknown field colour' },
      { line: 2, reason: 'created must be a date as YYYY-MM-DD' },
      { line: 3, reason: 'missing origin' },
    ]);
  });

  it('a foreign line keeps its content, date, tags and id, and an entry without a date has no created field', () => {
    const read = parseMemoryJsonl(
      [
        JSON.stringify({ content: 'Deploy on Fridays is banned.\nSecond line.', date: '2026-04-10', tags: ['ops'], id: 'deploy-rule' }),
        JSON.stringify({ content: '  Plain note  ' }),
      ].join('\n'),
    );
    expect(read.bad).toEqual([]);
    expect(read.entries[0]).toEqual({
      id: 'deploy-rule',
      origin: 'imported',
      title: 'Deploy on Fridays is banned.',
      body: 'Deploy on Fridays is banned.\nSecond line.',
      created: '2026-04-10',
      tags: ['ops'],
    });
    expect(read.entries[1].id).toMatch(/^ext-[0-9a-f]{16}$/);
    expect(read.entries[1].origin).toBe('imported');
    expect(read.entries[1].title).toBe('Plain note');
    expect(read.entries[1]).not.toHaveProperty('created');
    expect(read.entries[1]).not.toHaveProperty('tags');
  });

  it('a foreign line without an id gets the same id on every read, and a changed text gets another', () => {
    const line = JSON.stringify({ content: 'Same text', date: '2026-04-10' });
    const first = parseMemoryJsonl(line).entries[0].id;
    expect(parseMemoryJsonl(line).entries[0].id).toBe(first);
    expect(parseMemoryJsonl(JSON.stringify({ content: 'Other text', date: '2026-04-10' })).entries[0].id).not.toBe(first);
  });

  it('a foreign line with a bad date, tags, id or text, or that is not an object, is reported', () => {
    const read = parseMemoryJsonl(
      [
        JSON.stringify({ content: 'x', date: '2026-13-01' }),
        JSON.stringify({ content: '   ' }),
        JSON.stringify({ content: 'x', tags: 'ops' }),
        JSON.stringify({ content: 'x', id: 'bad id' }),
        '[1,2]',
      ].join('\n'),
    );
    expect(read.entries).toEqual([]);
    expect(read.bad.map((bad) => bad.line)).toEqual([1, 2, 3, 4, 5]);
    expect(read.bad[0].reason).toBe('date must be a date as YYYY-MM-DD');
    expect(read.bad[1].reason).toBe('content must be a non-empty text');
    expect(read.bad[2].reason).toBe('tags must be a list of non-empty texts');
    expect(read.bad[3].reason).toMatch(/^id must be an id/);
    expect(read.bad[4].reason).toBe('not a JSON object');
  });

  it('refuses to write an entry that would not read back', () => {
    expect(() => formatMemoryJsonl([owner({ origin: 'nobody' as unknown as MemoryOrigin })])).toThrow(
      /^entry use-postgres cannot be written: origin /,
    );
  });

  it('refuses to write an entry whose line is longer than the limit', () => {
    expect(() => formatMemoryJsonl([owner({ body: 'x'.repeat(MAX_JSONL_LINE_BYTES) })])).toThrow(
      `entry use-postgres cannot be written: longer than ${MAX_JSONL_LINE_BYTES} bytes once written`,
    );
  });

  it('a foreign line that fits once stored is planned, written and read back', () => {
    // Once stored, the line also carries v, id, origin and an 80-character title: 156 bytes beyond its content.
    const read = parseMemoryJsonl(JSON.stringify({ content: 'x'.repeat(MAX_JSONL_LINE_BYTES - 156) }));
    expect(read.bad).toEqual([]);
    const plan = planMemoryImport(read.entries, []);
    expect(plan.refused).toEqual([]);
    const file = join(dir, 'store.jsonl');
    writeMemoryJsonl(file, plan.added);
    expect(readMemoryJsonl(file)).toEqual({ entries: plan.added, bad: [] });
  });

  it('a foreign line that would be longer than the limit once stored is reported, and the line before it still loads', () => {
    const read = parseMemoryJsonl(
      [
        JSON.stringify({ content: 'x'.repeat(MAX_JSONL_LINE_BYTES - 156) }),
        JSON.stringify({ content: 'x'.repeat(MAX_JSONL_LINE_BYTES - 155) }),
      ].join('\n'),
    );
    expect(read.entries).toHaveLength(1);
    expect(read.bad).toEqual([{ line: 2, reason: `longer than ${MAX_JSONL_LINE_BYTES} bytes once written` }]);
  });
});

describe('memory import plan', () => {
  it('a new entry is added as imported, keeps its dates, and gets no recall approval', () => {
    const plan = planMemoryImport([owner({ id: 'x' })], []);
    expect(plan.same).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.added).toHaveLength(1);
    const [added] = plan.added;
    expect(added.origin).toBe('imported');
    expect(added.created).toBe('2026-03-02');
    expect(added.valid_from).toBe('2026-03-01');
    expect(added).not.toHaveProperty('recall');
    expect(added).not.toHaveProperty('recall_summary');
  });

  it('an entry with the same content is the same, whatever its origin or recall approval', () => {
    const plan = planMemoryImport([{ ...owner({ origin: 'agent' }), recall: false }], [owner()]);
    expect(plan).toEqual({ added: [], same: ['use-postgres'], conflicts: [], refused: [] });
  });

  it('a changed body or date is a conflict that names the fields, and is not added', () => {
    const plan = planMemoryImport([owner({ body: 'We use Postgres 17.', valid_from: '2026-03-05' })], [owner()]);
    expect(plan).toEqual({
      added: [],
      same: [],
      conflicts: [{ id: 'use-postgres', fields: ['body', 'valid_from'] }],
      refused: [],
    });
  });

  it('a new entry that is longer than the limit once written is refused, and the other entries are still planned', () => {
    // Stored as imported, a team origin grows by 4 bytes: this line is within the limit when read, but not when written.
    const empty = nativeLine({ id: 'n', origin: 'team', title: 'N', body: '' });
    const line = nativeLine({ id: 'n', origin: 'team', title: 'N', body: 'x'.repeat(MAX_JSONL_LINE_BYTES - empty.length) });
    const read = parseMemoryJsonl([validA, line].join('\n'));
    expect(read.bad).toEqual([]);
    const plan = planMemoryImport(read.entries, []);
    expect(plan.added.map((entry) => entry.id)).toEqual(['a']);
    expect(plan.refused).toEqual([{ id: 'n', reason: `longer than ${MAX_JSONL_LINE_BYTES} bytes once written` }]);
  });

  it('two identical lines in one import count once, and two different ones conflict', () => {
    expect(planMemoryImport([owner(), owner()], [])).toMatchObject({
      added: [{ id: 'use-postgres' }],
      same: ['use-postgres'],
      conflicts: [],
    });
    expect(planMemoryImport([owner(), owner({ body: 'other' })], [])).toMatchObject({
      added: [{ id: 'use-postgres' }],
      same: [],
      conflicts: [{ id: 'use-postgres', fields: ['body'] }],
    });
  });

  it('importing the same file again adds nothing new', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-jsonl-import-'));
    try {
      const file = join(dir, 'store.jsonl');
      const source = parseMemoryJsonl(
        [
          validA,
          validB,
          JSON.stringify({ content: 'Foreign note with a date', date: '2026-04-10', tags: ['ops'] }),
          JSON.stringify({ content: 'Foreign note without a date' }),
        ].join('\r\n'),
      );
      const first = planMemoryImport(source.entries, readMemoryJsonl(file).entries);
      expect(first.added).toHaveLength(4);
      writeMemoryJsonl(file, first.added);

      const second = planMemoryImport(source.entries, readMemoryJsonl(file).entries);
      expect(second.added).toEqual([]);
      expect(second.conflicts).toEqual([]);
      expect(second.same).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
