import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBoundedJsonl, readJsonlRows } from '../bounded-jsonl.js';

// A durable append whose data contains `shortWrite` is reported as one byte written, as a short write does.
const fsDouble = vi.hoisted(() => ({ shortWrite: null as string | null }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const writeSync = (...args: Parameters<typeof actual.writeSync>): number => {
    const data: unknown = args[1];
    if (typeof data === 'string' && fsDouble.shortWrite !== null && data.includes(fsDouble.shortWrite)) return 1;
    return actual.writeSync(...args);
  };
  return { ...actual, writeSync };
});

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bounded-jsonl-'));
  file = join(dir, 'rows.jsonl');
  fsDouble.shortWrite = null;
});

afterEach(() => {
  fsDouble.shortWrite = null;
  rmSync(dir, { recursive: true, force: true });
});

const text = (): string => readFileSync(file, 'utf8');

describe('default append, as cron-history uses it', () => {
  it('appends one JSON line per row, byte for byte', () => {
    expect(appendBoundedJsonl(file, { n: 1 }, { keep: 10 })).toBe(true);
    appendBoundedJsonl(file, { n: 2 }, { keep: 10 });
    expect(text()).toBe('{"n":1}\n{"n":2}\n');
  });

  it('caps a file once it holds more than twice keep rows, keeping the newest keep rows in their order', () => {
    for (let n = 1; n <= 7; n += 1) appendBoundedJsonl(file, { n }, { keep: 2 });
    expect(text()).toBe('{"n":4}\n{"n":5}\n{"n":6}\n{"n":7}\n');
  });
});

describe('retain', () => {
  it('keeps a retained row whatever the cap, and does not count it towards the cap', () => {
    const retain = (row: unknown): boolean => (row as { keep?: boolean }).keep === true;
    appendBoundedJsonl(file, { n: 1, keep: true }, { keep: 1, retain });
    for (let n = 2; n <= 5; n += 1) appendBoundedJsonl(file, { n }, { keep: 1, retain });
    expect(text()).toBe('{"n":1,"keep":true}\n{"n":4}\n{"n":5}\n');
  });
});

describe('durable', () => {
  it('a line cut short does not swallow the row appended after it', () => {
    writeFileSync(file, '{"n":1}\n{"n":2');
    appendBoundedJsonl(file, { n: 3 }, { keep: 10, durable: true });
    expect(text()).toBe('{"n":1}\n{"n":2\n{"n":3}\n');
    expect(readJsonlRows(file)).toEqual([{ n: 1 }, { n: 3 }]);
  });

  it('a write that stores fewer bytes than its data throws', () => {
    fsDouble.shortWrite = '"short":true';
    expect(() => appendBoundedJsonl(file, { short: true }, { keep: 10, durable: true })).toThrow(/short write/);
    expect(readJsonlRows(file)).toEqual([]);
  });
});

describe('rows and when', () => {
  it('an array appends its rows in order and returns true', () => {
    expect(appendBoundedJsonl(file, [{ n: 1 }, { n: 2 }], { keep: 10 })).toBe(true);
    expect(text()).toBe('{"n":1}\n{"n":2}\n');
  });

  it('an empty array writes nothing and returns false', () => {
    expect(appendBoundedJsonl(file, [], { keep: 10 })).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('a when that declines writes nothing, and sees the rows of the file without the new ones', () => {
    appendBoundedJsonl(file, { n: 1 }, { keep: 10 });
    let seen: unknown[] = [];
    const written = appendBoundedJsonl(file, { n: 2 }, {
      keep: 10,
      when: (rows) => {
        seen = rows;
        return false;
      },
    });
    expect(written).toBe(false);
    expect(seen).toEqual([{ n: 1 }]);
    expect(text()).toBe('{"n":1}\n');
  });

  it('a when that accepts writes the rows and returns true', () => {
    expect(appendBoundedJsonl(file, { n: 1 }, { keep: 10, when: () => true })).toBe(true);
    expect(text()).toBe('{"n":1}\n');
  });
});
