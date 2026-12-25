/**
 * JSON results of the tool-result compression (scripts/lib/tool-output-compress-json.mjs, reached through
 * compressToolOutput): an array of objects that share one key set becomes a column table when that saves 30%, JSON
 * whitespace is removed when that saves enough, and otherwise a top-level array is cut to at most 15 items with a marker
 * that names the stored original.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compressToolOutput } from '../../scripts/lib/tool-output-compress.mjs';
import { unpackJsonTable } from '../../scripts/lib/tool-output-compress-json.mjs';

type Row = Record<string, unknown>;

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'omc-compress-json-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const storeIn = (stateRoot: string) => ({ stateRoot, session: 's1' });

// 1 000 objects with one key set. Row 500 has status 'error', row 700 has ms 9000.
const uniformRows = (): Row[] =>
  Array.from({ length: 1000 }, (_, i) => ({
    id: i,
    name: `item-${i}`,
    status: i === 500 ? 'error' : 'ok',
    ms: i === 700 ? 9000 : 10 + (i % 17),
  }));

// 1 000 objects with seven key sets, so no key set reaches 90%. Row 400 has status 'error', row 700 has ms 9000.
const mixedRows = (): Row[] =>
  Array.from({ length: 1000 }, (_, i) => ({
    id: i,
    name: `job-${i}`,
    status: i === 400 ? 'error' : 'ok',
    ms: i === 700 ? 9000 : 40 + (i % 13),
    [`extra${i % 7}`]: i,
  }));

describe('compressToolOutput: JSON tables', () => {
  // The first line of a table result is the table; the second is its marker.
  const table = (text: string) => text.split('\n')[0];

  it('turns 1 000 uniform objects into a column table at least 30% smaller, and restores them', () => {
    const rows = uniformRows();
    const text = JSON.stringify(rows);
    const result = compressToolOutput({ toolName: 'Bash', text, store: storeIn(makeTempDir()) });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('json');
    expect(result!.text.startsWith('{"$cols":["id","name","status","ms"],"$rows":[')).toBe(true);
    expect(bytes(result!.text)).toBeLessThanOrEqual(bytes(text) * 0.7);
    expect(result!.savedBytes).toBe(bytes(text) - bytes(result!.text));
    expect(unpackJsonTable(JSON.parse(table(result!.text)))).toEqual(rows);
  });

  it('keeps rows with another key set as objects when 90% of the rows share one key set', () => {
    const rows = uniformRows().map((row, i) => (i % 20 === 0 ? { ...row, note: `row ${i}` } : row));
    const text = JSON.stringify(rows);
    const result = compressToolOutput({ toolName: 'Bash', text, store: storeIn(makeTempDir()) });

    expect(result).not.toBeNull();
    expect(result!.text.startsWith('{"$cols":')).toBe(true);
    const packed = JSON.parse(table(result!.text)) as { $rows: unknown[] };
    expect(packed.$rows.filter((row) => !Array.isArray(row)).length).toBe(50);
    expect(unpackJsonTable(JSON.parse(table(result!.text)))).toEqual(rows);
  });

  it('writes the table with a marker that names the stored original and the layout', () => {
    const root = makeTempDir();
    const text = JSON.stringify(uniformRows());
    const result = compressToolOutput({ toolName: 'Bash', text, store: storeIn(root) });

    const marker = result!.text.split('\n')[1];
    const match = /^\[omc-compressed: table, .+; original: (.+)\]$/.exec(marker);
    expect(match).not.toBeNull();
    expect(match![1].startsWith(join(root, 'state', 'compress', 's1') + '/')).toBe(true);
    expect(readFileSync(match![1], 'utf8')).toBe(text);
  });

  it('builds no table and no cut when a number of the text does not read back as written', () => {
    const text = JSON.stringify(uniformRows()).replace('"id":0,', '"id":1234567890123456789,');

    expect(compressToolOutput({ toolName: 'Bash', text })).toBeNull();
    expect(compressToolOutput({ toolName: 'Bash', text, store: storeIn(makeTempDir()) })).toBeNull();
  });

  it('builds no table for 1 000 rows with seven key sets', () => {
    const result = compressToolOutput({ toolName: 'Bash', text: JSON.stringify(mixedRows()), store: storeIn(makeTempDir()) });

    expect(result).not.toBeNull();
    expect(result!.text.startsWith('[')).toBe(true);
  });

  it('builds no table that saves under 30%, and cuts the items instead', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ v: `${i}${'x'.repeat(60)}` }));
    const result = compressToolOutput({ toolName: 'Bash', text: JSON.stringify(rows), store: storeIn(makeTempDir()) });

    expect(result).not.toBeNull();
    expect(result!.text.startsWith('[')).toBe(true);
  });
});

describe('compressToolOutput: JSON cuts', () => {
  it('keeps at most 15 items: the first and last 3, the error item and the slow item', () => {
    const result = compressToolOutput({ toolName: 'Bash', text: JSON.stringify(mixedRows()), store: storeIn(makeTempDir()) });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('json');
    const kept = JSON.parse(result!.text.split('\n')[0]) as Row[];
    expect(kept.length).toBeLessThanOrEqual(15);
    expect(kept.some((row) => row.status === 'error')).toBe(true);
    expect(kept.some((row) => row.ms === 9000)).toBe(true);
    expect(kept.slice(0, 3).map((row) => row.id)).toEqual([0, 1, 2]);
    expect(kept.slice(-3).map((row) => row.id)).toEqual([997, 998, 999]);
  });

  it.each([
    ['level', { level: 'error' }],
    ['severity', { severity: 'ERROR' }],
    ['state', { state: 'FAILURE' }],
    ['conclusion', { status: 'completed', conclusion: 'failure' }],
    ['result', { result: 'failed' }],
    ['errors', { errors: ['disk full'] }],
    ['error', { error: 'timeout' }],
    ['level fatal', { level: 'fatal' }],
    ['severity CRITICAL', { severity: 'CRITICAL' }],
    ['level crit', { level: 'crit' }],
    ['levelname ERROR', { levelname: 'ERROR' }],
  ])('keeps an item whose %s names an error, from the middle of a list', (_key, fields) => {
    const rows: Array<Record<string, unknown>> = Array.from({ length: 60 }, (_, i) => ({ id: i, msg: `${'m'.repeat(300)} ${i}`, level: 'info' }));
    rows[30] = { id: 30, msg: `${'m'.repeat(300)} 30`, ...fields };
    const result = compressToolOutput({ toolName: 'Bash', text: JSON.stringify(rows), store: storeIn(makeTempDir()) });
    const kept = JSON.parse(result!.text.split('\n')[0]) as Array<{ id: number }>;

    expect(result!.kind).toBe('json');
    expect(kept.some((row) => row.id === 30)).toBe(true);
  });

  it('keeps at most 15 items when more items are numeric outliers', () => {
    // Every 25th item is far from the rest, more than 2 standard deviations: 40 outliers, and 15 are kept.
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i, v: i % 25 === 0 ? 100000 : 1, msg: 'x'.repeat(200) }));
    const result = compressToolOutput({ toolName: 'Bash', text: JSON.stringify(rows), store: storeIn(makeTempDir()) });
    const kept = JSON.parse(result!.text.split('\n')[0]) as unknown[];

    expect(result!.kind).toBe('json');
    expect(kept).toHaveLength(15);
  });

  it('keeps every error item even past 15 items', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i, status: i % 50 === 10 ? 'error' : 'ok', [`extra${i % 7}`]: i }));
    const result = compressToolOutput({ toolName: 'Bash', text: JSON.stringify(rows), store: storeIn(makeTempDir()) });
    const kept = JSON.parse(result!.text.split('\n')[0]) as Row[];

    expect(kept.filter((row) => row.status === 'error').length).toBe(20);
  });

  it('writes the marker with the kept and the total item counts and the path of the stored original', () => {
    const root = makeTempDir();
    const text = JSON.stringify(mixedRows());
    const result = compressToolOutput({ toolName: 'Bash', text, store: storeIn(root) });

    const lines = result!.text.split('\n');
    const kept = JSON.parse(lines[0]) as Row[];
    const match = /^\[omc-compressed: (\d+) of 1000 items; original: (.+)\]$/.exec(lines[1]);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(kept.length);
    expect(match![2].startsWith(join(root, 'state', 'compress', 's1') + '/')).toBe(true);
    expect(readFileSync(match![2], 'utf8')).toBe(text);
  });

  it('keeps every kept item as it is in the input', () => {
    const rows = mixedRows();
    const result = compressToolOutput({ toolName: 'Bash', text: JSON.stringify(rows), store: storeIn(makeTempDir()) });
    const kept = JSON.parse(result!.text.split('\n')[0]) as Row[];

    for (const row of kept) expect(rows).toContainEqual(row);
  });

  it('returns null without a store, because the marker would name no original', () => {
    expect(compressToolOutput({ toolName: 'Bash', text: JSON.stringify(mixedRows()) })).toBeNull();
  });

  it('returns null when the original cannot be stored', () => {
    const blocker = join(makeTempDir(), 'not-a-directory');
    writeFileSync(blocker, 'x');

    expect(compressToolOutput({ toolName: 'Bash', text: JSON.stringify(mixedRows()), store: storeIn(blocker) })).toBeNull();
  });
});

describe('compressToolOutput: JSON whitespace', () => {
  it('removes the whitespace outside strings from an indented object without arrays', () => {
    const value = {
      service: 'api',
      settings: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`key${i}`, { enabled: i % 2 === 0, label: `label  ${i}` }])),
    };
    const text = JSON.stringify(value, null, 4);
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('json');
    expect(result!.text).not.toContain('\n');
    expect(JSON.parse(result!.text)).toEqual(JSON.parse(text));
    expect(result!.text).toContain('label  1');
  });

  it('returns null for JSON that is already minified and has no arrays', () => {
    const value = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`key${i}`, { enabled: i % 2 === 0, label: `label ${i}` }]));

    expect(compressToolOutput({ toolName: 'Bash', text: JSON.stringify(value), store: storeIn(makeTempDir()) })).toBeNull();
  });

  it('returns null for JSON read by the Read tool', () => {
    expect(compressToolOutput({ toolName: 'Read', text: JSON.stringify(mixedRows()) })).toBeNull();
  });

  it('treats text that starts with a bracket but is not JSON as a log', () => {
    const text = Array.from({ length: 200 }, (_, i) => `[INFO] step ${i} ${'.'.repeat(40)}`).join('\n') + '\n';
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('log');
  });
});

describe('unpackJsonTable', () => {
  it('returns a value without a table unchanged', () => {
    const value = { a: [1, 2, { b: 'c' }], d: null };

    expect(unpackJsonTable(value)).toEqual(value);
  });
});
