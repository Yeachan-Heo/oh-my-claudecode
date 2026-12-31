// Memory history: baseline, certain and uncertain rows, limits, the lock, corrupt files and file modes.
// OMC_HOME and CLAUDE_CONFIG_DIR point into a temporary directory; time is passed as `now`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMemoryChanges, historyDirOf, memoryHistoryOn, pruneChanges, readChanges, recordMemoryChanges, textAfterWrite } from '../../scripts/lib/memory-history.mjs';

const KEYS = ['OMC_HOME', 'CLAUDE_CONFIG_DIR'] as const;
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T10:00:00Z');
const saved: Record<string, string | undefined> = {};
let box: string;
let memory: string;
let clock: number;

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  box = mkdtempSync(join(tmpdir(), 'omc-memory-history-'));
  memory = join(box, 'config', 'projects', 'p', 'memory');
  process.env.OMC_HOME = join(box, 'omc');
  process.env.CLAUDE_CONFIG_DIR = join(box, 'config');
  clock = T0 / 1000;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(box, { recursive: true, force: true });
});

// Writes a memory file and moves its mtime forward, so a rewrite of the same size still counts as a change.
function put(name: string, text: string): void {
  mkdirSync(memory, { recursive: true });
  const path = join(memory, name);
  writeFileSync(path, text);
  clock += 1;
  utimesSync(path, clock, clock);
}

type Row = ReturnType<typeof readChanges>[number];
type Written = { before: string | null; after: string | null };

function record(sessionId: string, event: 'start' | 'tool', own?: Record<string, Written | string | null>, now = T0): void {
  recordMemoryChanges({ memoryDir: memory, sessionId, event, own, now });
}

function historyFile(name: string): string {
  return join(historyDirOf(memory), name);
}

// The rows as they are one day after T0, so no row written by these tests is older than 90 days at that time.
const NOW = T0 + DAY;
function rowsOf(): Row[] {
  return readChanges(memory, NOW);
}

// The lines added by the edits of a row, in order.
function addedOf(row: Row): string[] {
  return row.files.flatMap((file) => (file.kind === 'edit' ? file.hunks.flatMap((hunk) => hunk.added) : []));
}

// The lines removed by the edits of a row, in order.
function removedOf(row: Row): string[] {
  return row.files.flatMap((file) => (file.kind === 'edit' ? file.hunks.flatMap((hunk) => hunk.removed) : []));
}

type Change = Row['files'][number];

// The text of a file after one change: a create gives its text, a delete no text, an edit splices each hunk in at `at`.
// The hunks are in the order of the text they change, so each `at` is a position in the text that the earlier hunks left.
function textAfter(text: string | null, change: Change): string | null {
  if (change.kind === 'create') return change.text;
  if (change.kind === 'delete') return null;
  let lines = (text ?? '').split('\n');
  for (const hunk of change.hunks) {
    lines = [...lines.slice(0, hunk.at), ...hunk.added, ...lines.slice(hunk.at + hunk.removed.length)];
  }
  return lines.join('\n');
}

// Replays the chain of one file from `start`: each row that names the file moves the text on, and the text must be the one
// read from disk after that row (`disk[i]` after rows[i]). The replay uses the hunk positions, not a search of the text.
function expectChain(rows: Row[], name: string, start: string | null, disk: (string | null)[]): void {
  expect(disk).toHaveLength(rows.length);
  let text = start;
  rows.forEach((row, i) => {
    const change = row.files.find((file) => file.name === name);
    if (change) text = textAfter(text, change);
    expect(text).toBe(disk[i]);
  });
}

describe('memoryHistoryOn', () => {
  it('is on only for OMC_MEMORY_HISTORY set to exactly 1', () => {
    expect(memoryHistoryOn({})).toBe(false);
    expect(memoryHistoryOn({ OMC_MEMORY_HISTORY: '0' })).toBe(false);
    expect(memoryHistoryOn({ OMC_MEMORY_HISTORY: 'true' })).toBe(false);
    expect(memoryHistoryOn({ OMC_MEMORY_HISTORY: '1' })).toBe(true);
  });
});

describe('recordMemoryChanges', () => {
  it('writes no row for an existing memory on the first call', () => {
    put('MEMORY.md', 'A\n');
    record('s0', 'start');
    expect(rowsOf()).toEqual([]);
    expect(existsSync(historyFile('index.json'))).toBe(true);
  });

  it('writes one create row for the first file of a memory that did not exist', () => {
    record('s1', 'start');
    put('MEMORY.md', 'A\n');
    record('s1', 'tool', { 'MEMORY.md': { before: null, after: 'A\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: true, session: 's1', event: 'tool', files: [{ name: 'MEMORY.md', kind: 'create', text: 'A\n' }] });
  });

  it('splits an outside change and the edit that follows it into an uncertain and a certain row', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nX\n');
    put('MEMORY.md', 'A\nX\nY\n');
    record('s1', 'tool', { 'MEMORY.md': { before: 'A\nX\n', after: 'A\nX\nY\n' } }, T0 + 1000);
    const [outside, edit] = rowsOf();
    expect(outside).toMatchObject({ certain: false, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(outside.files[0]).toMatchObject({ hunks: expect.any(Array) });
    expect(edit).toMatchObject({ certain: true, event: 'tool', files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(addedOf(outside)).toEqual(['X']);
    expect(addedOf(edit)).toEqual(['Y']);
  });

  it('writes one uncertain row for a change that came without originalFile', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: false, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
  });

  it('writes a separate uncertain row for another .md file changed outside the author', () => {
    put('MEMORY.md', 'A\n');
    put('b.md', '1\n');
    record('s1', 'start');
    put('b.md', '2\n');
    record('s1', 'tool', {}, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: false, files: [{ name: 'b.md', kind: 'edit' }] });
  });

  it('writes a delete row with the full text of a removed file, and nothing when the whole directory goes', () => {
    put('MEMORY.md', 'A\n');
    put('b.md', 'B\n');
    record('s1', 'start');
    rmSync(join(memory, 'b.md'));
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()[0]).toMatchObject({ files: [{ name: 'b.md', kind: 'delete', text: 'B\n' }] });
    rmSync(memory, { recursive: true, force: true });
    record('s1', 'tool', {}, T0 + 2000);
    expect(rowsOf()).toHaveLength(1);
  });

  it('writes nothing when only the modified line of the header changed, but refreshes the stored text', () => {
    put('MEMORY.md', '---\nname: x\nmodified: 2026-01-01\n---\nA\n');
    record('s1', 'start');
    put('MEMORY.md', '---\nname: x\nmodified: 2026-12-31\n---\nA\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()).toEqual([]);
    const texts = JSON.parse(readFileSync(historyFile('texts.json'), 'utf8'));
    expect(texts['MEMORY.md']).toContain('modified: 2026-12-31');
  });

  it('keeps a row small: one added line in a 20 KB file', () => {
    const body = 'line of memory text\n'.repeat(1000);
    put('MEMORY.md', body);
    record('s1', 'start');
    put('MEMORY.md', `${body}new line\n`);
    record('s1', 'tool', {}, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]).length).toBeLessThan(1024);
  });

  it('drops a row older than 90 days on a write once the daily prune is due', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    put('MEMORY.md', 'A\nZ\nW\n');
    record('s1', 'tool', {}, T0 + 91 * DAY);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0].at).toBe(new Date(T0 + 91 * DAY).toISOString());
  });

  it('does not change the rows when a late writer hands over the same change to applyMemoryChanges', () => {
    put('MEMORY.md', 'A\n');
    record('s2', 'start');
    put('MEMORY.md', 'A\nX\nY\n');
    record('s2', 'tool', { 'MEMORY.md': { before: 'A\n', after: 'A\nX\nY\n' } }, T0 + 1000);
    expect(rowsOf()).toHaveLength(1);
    // The late hook runs after the file was touched again, so the write is looked at, not skipped by the stat.
    put('MEMORY.md', 'A\nX\nY\n');
    applyMemoryChanges({ memoryDir: memory, sessionId: 's2', event: 'tool', own: { 'MEMORY.md': { before: 'A\n', after: 'A\nX\nY\n' } }, now: T0 + 2000 });
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0].certain).toBe(true);
    expect(addedOf(rows[0])).toEqual(['X', 'Y']);
    const texts = JSON.parse(readFileSync(historyFile('texts.json'), 'utf8'));
    expect(texts['MEMORY.md']).toBe('A\nX\nY\n');
  });

  it('remembers a file over 256 KiB as skipped and writes no row for it', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\n'.repeat(140_000));
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()).toEqual([]);
    const index = JSON.parse(readFileSync(historyFile('index.json'), 'utf8'));
    expect(index.files['MEMORY.md']).toMatchObject({ size: 280_000, skipped: true });
  });

  it.skipIf(process.platform === 'win32')('ignores dot files and links', () => {
    const outside = join(box, 'outside.md');
    writeFileSync(outside, 'secret\n');
    put('MEMORY.md', 'A\n');
    put('.hidden.md', 'h1\n');
    symlinkSync(outside, join(memory, 'link.md'));
    record('s1', 'start');
    put('.hidden.md', 'h2\n');
    writeFileSync(outside, 'secret changed\n');
    put('MEMORY.md', 'A\nB\n');
    record('s1', 'tool', {}, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0].files.map((file) => file.name)).toEqual(['MEMORY.md']);
    const index = JSON.parse(readFileSync(historyFile('index.json'), 'utf8'));
    expect(Object.keys(index.files)).toEqual(['MEMORY.md']);
  });

  it('treats a corrupt index.json as missing and keeps the rows', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()).toHaveLength(1);
    writeFileSync(historyFile('index.json'), '{not json');
    expect(() => record('s1', 'tool', {}, T0 + 2000)).not.toThrow();
    expect(rowsOf()).toHaveLength(1);
    const index = JSON.parse(readFileSync(historyFile('index.json'), 'utf8'));
    expect(index.files['MEMORY.md']).toBeDefined();
  });

  it('keeps lines of changes.jsonl that are not rows and reads a corrupt texts.json as no text', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    const changes = historyFile('changes.jsonl');
    writeFileSync(changes, `${readFileSync(changes, 'utf8')}not a row\n`);
    writeFileSync(historyFile('texts.json'), '[oops');
    put('MEMORY.md', 'A\nZ\nQ\n');
    expect(() => record('s1', 'tool', {}, T0 + 2000)).not.toThrow();
    // The text before the change is not known, so the change is not taken for the creation of a file.
    expect(rowsOf()).toHaveLength(1);
    expect(readFileSync(changes, 'utf8')).toContain('not a row\n');
    const texts = JSON.parse(readFileSync(historyFile('texts.json'), 'utf8'));
    expect(texts['MEMORY.md']).toBe('A\nZ\nQ\n');
  });

  it('writes a change once when the state cannot be saved and the same change is recorded again', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nX\n');
    const own = { 'MEMORY.md': { before: 'A\n', after: 'A\nX\n' } };
    // A folder in place of texts.json makes saving the state fail after the row is written.
    rmSync(historyFile('texts.json'));
    mkdirSync(historyFile('texts.json'));
    expect(() => record('s1', 'tool', own, T0 + 1000)).toThrow();
    rmSync(historyFile('texts.json'), { recursive: true });
    record('s1', 'tool', own, T0 + 2000);
    expect(rowsOf()).toHaveLength(1);
  });

  it('does not keep a change over 256 KiB and keeps the rows before it', () => {
    put('MEMORY.md', 'A\n');
    put('b.md', 'B\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nX\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()).toHaveLength(1);
    // Two files with a 200 KB line each make one change of about 400 KB, which is left out.
    put('MEMORY.md', `A\nX\n${'y'.repeat(200_000)}\n`);
    put('b.md', `B\n${'z'.repeat(200_000)}\n`);
    record('s1', 'tool', {}, T0 + 2000);
    expect(rowsOf()).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('gives the history directory mode 0700 and its files 0600', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(statSync(historyDirOf(memory)).mode & 0o777).toBe(0o700);
    for (const name of ['index.json', 'texts.json', 'changes.jsonl']) {
      expect(statSync(historyFile(name)).mode & 0o777).toBe(0o600);
    }
  });

  it.skipIf(process.platform === 'win32')('keys a symlinked config directory and its real path to one history', () => {
    const real = join(box, 'real');
    mkdirSync(real);
    symlinkSync(real, join(box, 'link'));
    process.env.CLAUDE_CONFIG_DIR = join(box, 'link');
    memory = join(box, 'link', 'projects', 'p', 'memory');
    record('s1', 'start');
    put('MEMORY.md', 'A\n');
    record('s1', 'tool', { 'MEMORY.md': null }, T0 + 1000);
    expect(rowsOf()).toHaveLength(1);
    expect(readChanges(join(real, 'projects', 'p', 'memory'))).toHaveLength(1);
    expect(readdirSync(join(process.env.OMC_HOME ?? '', 'state', 'claude-memory-history'))).toHaveLength(1);
  });

  it('writes the rows of another session before and after the author write in one window, in order', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    // Another session writes X before the author's write, the author writes Y, and another session writes Z after it.
    put('MEMORY.md', 'A\nX\n');
    put('MEMORY.md', 'A\nX\nY\n');
    put('MEMORY.md', 'A\nX\nY\nZ\n');
    record('s1', 'tool', { 'MEMORY.md': { before: 'A\nX\n', after: 'A\nX\nY\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([false, true, false]);
    expect(addedOf(rows[0])).toEqual(['X']);
    expect(rows[1]).toMatchObject({ session: 's1', event: 'tool' });
    expect(addedOf(rows[1])).toEqual(['Y']);
    expect(addedOf(rows[2])).toEqual(['Z']);
    expectChain(rows, 'MEMORY.md', 'A\n', ['A\nX\n', 'A\nX\nY\n', 'A\nX\nY\nZ\n']);
  });

  it('writes one certain row for two files of one author write, when another session changed one of them after it', () => {
    put('a.md', 'a\n');
    put('b.md', 'b\n');
    record('s1', 'start');
    put('a.md', 'a\nX\n');
    put('b.md', 'b\nY\n');
    // Another session appends Z to a.md after the author's write, before the hook runs.
    put('a.md', 'a\nX\nZ\n');
    record('s1', 'tool', { 'a.md': { before: 'a\n', after: 'a\nX\n' }, 'b.md': { before: 'b\n', after: 'b\nY\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([true, false]);
    expect(rows[0]).toMatchObject({ session: 's1', event: 'tool' });
    expect(rows[0].files.map((file) => file.name)).toEqual(['a.md', 'b.md']);
    expect(addedOf(rows[0])).toEqual(['X', 'Y']);
    expect(addedOf(rows[1])).toEqual(['Z']);
    expectChain(rows, 'a.md', 'a\n', ['a\nX\n', 'a\nX\nZ\n']);
    expectChain(rows, 'b.md', 'b\n', ['b\nY\n', 'b\nY\n']);
  });

  it('replays a delete by another session and the create of the author as a chain', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    rmSync(join(memory, 'MEMORY.md'));
    put('MEMORY.md', 'B\n');
    record('s1', 'tool', { 'MEMORY.md': { before: null, after: 'B\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([false, true]);
    expect(rows[0].files).toEqual([expect.objectContaining({ name: 'MEMORY.md', kind: 'delete', text: 'A\n' })]);
    expect(rows[1].files).toEqual([expect.objectContaining({ name: 'MEMORY.md', kind: 'create', text: 'B\n' })]);
    expectChain(rows, 'MEMORY.md', 'A\n', [null, 'B\n']);
  });

  it('replays a create by another session and the edit of the author as a chain', () => {
    put('other.md', 'O\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\n');
    put('MEMORY.md', 'A\nX\n');
    record('s1', 'tool', { 'MEMORY.md': { before: 'A\n', after: 'A\nX\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([false, true]);
    expect(rows[0].files).toEqual([expect.objectContaining({ name: 'MEMORY.md', kind: 'create', text: 'A\n' })]);
    expect(addedOf(rows[1])).toEqual(['X']);
    expectChain(rows, 'MEMORY.md', null, ['A\n', 'A\nX\n']);
  });

  it('writes one uncertain row when another hook recorded the author write already', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    const own = { 'MEMORY.md': { before: 'A\n', after: 'A\nX\n' } };
    put('MEMORY.md', 'A\nX\n');
    record('s1', 'tool', own, T0 + 1000);
    // Another session writes Z, then the late hook of the same write is recorded.
    put('MEMORY.md', 'A\nX\nZ\n');
    record('s1', 'tool', own, T0 + 2000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([true, false]);
    expect(addedOf(rows[1])).toEqual(['Z']);
    expectChain(rows, 'MEMORY.md', 'A\n', ['A\nX\n', 'A\nX\nZ\n']);
  });

  it('writes one certain row when Claude Code adds a YAML header to the text of a Write', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', '---\nname: x\n---\nA\nB\n');
    record('s1', 'tool', { 'MEMORY.md': { before: 'A\n', after: 'A\nB\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: true, event: 'tool' });
    expect(addedOf(rows[0])).toEqual(['---', 'name: x', '---', 'B']);
    expectChain(rows, 'MEMORY.md', 'A\n', ['---\nname: x\n---\nA\nB\n']);
  });

  it('keeps a header field that another session changed as an uncertain row of its own', () => {
    const header = '---\nname: x\ndescription: stare\n---\n';
    put('MEMORY.md', `${header}A\n`);
    record('s1', 'start');
    // Another session changes the description after the author wrote B and before the hook runs.
    put('MEMORY.md', '---\nname: x\ndescription: nowe\n---\nA\nB\n');
    record('s1', 'tool', { 'MEMORY.md': { before: `${header}A\n`, after: `${header}A\nB\n` } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([true, false]);
    expect(addedOf(rows[0])).toEqual(['B']);
    expect(removedOf(rows[1])).toEqual(['description: stare']);
    expect(addedOf(rows[1])).toEqual(['description: nowe']);
    expectChain(rows, 'MEMORY.md', `${header}A\n`, [`${header}A\nB\n`, '---\nname: x\ndescription: nowe\n---\nA\nB\n']);
  });

  it('keeps the removal of a header by another session as an uncertain row of its own', () => {
    const header = '---\nname: x\n---\n';
    put('MEMORY.md', `${header}A\n`);
    record('s1', 'start');
    // Another session removes the header after the author wrote B and before the hook runs.
    put('MEMORY.md', 'A\nB\n');
    record('s1', 'tool', { 'MEMORY.md': { before: `${header}A\n`, after: `${header}A\nB\n` } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([true, false]);
    expect(addedOf(rows[0])).toEqual(['B']);
    expect(removedOf(rows[1])).toEqual(['---', 'name: x', '---']);
    expectChain(rows, 'MEMORY.md', `${header}A\n`, [`${header}A\nB\n`, 'A\nB\n']);
  });

  it('writes one certain row when another session adds a field to the header under the author write', () => {
    const header = '---\nname: x\n---\n';
    put('MEMORY.md', `${header}A\n`);
    record('s1', 'start');
    const disk = '---\nname: x\nowner: y\n---\nA\nB\n';
    put('MEMORY.md', disk);
    record('s1', 'tool', { 'MEMORY.md': { before: `${header}A\n`, after: `${header}A\nB\n` } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: true, event: 'tool' });
    expectChain(rows, 'MEMORY.md', `${header}A\n`, [disk]);
  });

  it('writes the line another session added by hand and the author write removed, when no hook saw it', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    // The line X is added by hand and removed by the author's write before the hook runs: the disk text is A again.
    put('MEMORY.md', 'A\n');
    record('s1', 'tool', { 'MEMORY.md': { before: 'A\nX\n', after: 'A\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows.map((row) => row.certain)).toEqual([false, true]);
    expect(addedOf(rows[0])).toEqual(['X']);
    expect(removedOf(rows[1])).toEqual(['X']);
    expectChain(rows, 'MEMORY.md', 'A\n', ['A\nX\n', 'A\n']);
  });

  it('writes one certain row for an Edit that empties new_string, and removes the line break with it', () => {
    const before = '# Rules\n- keep A\n- never push\n- keep C\n';
    put('MEMORY.md', before);
    record('s1', 'start');
    const after = '# Rules\n- keep A\n- keep C\n';
    expect(textAfterWrite('Edit', { old_string: '- never push', new_string: '' }, before)).toBe(after);
    put('MEMORY.md', after);
    record('s1', 'tool', { 'MEMORY.md': { before, after } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: true, event: 'tool', files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(removedOf(rows[0])).toEqual(['- never push']);
    expect(addedOf(rows[0])).toEqual([]);
  });

  it('takes the shrink of a file that was too large as an edit that removes its rules', () => {
    put('MEMORY.md', '# Rules\n- keep A\n- drop B\n');
    record('s1', 'start');
    put('MEMORY.md', '- filler\n'.repeat(40_000));
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()).toEqual([]);
    put('MEMORY.md', '# Rules\n- keep A\n');
    record('s1', 'tool', {}, T0 + 2000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: false, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(removedOf(rows[0])).toEqual(['- drop B']);
    expect(addedOf(rows[0])).toEqual([]);
  });

  it('starts the chain at the author write when a file skipped as too large has no text', () => {
    put('other.md', 'O\n');
    put('MEMORY.md', 'A\n'.repeat(140_000));
    record('s1', 'start');
    put('MEMORY.md', 'X\nY\n');
    record('s1', 'tool', { 'MEMORY.md': { before: 'X\n', after: 'X\nY\n' } }, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: true, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(addedOf(rows[0])).toEqual(['Y']);
    expectChain(rows, 'MEMORY.md', 'X\n', ['X\nY\n']);
  });

  it('removes the old rows when the memory folder is gone and a day has passed', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()).toHaveLength(1);
    rmSync(memory, { recursive: true, force: true });
    record('s1', 'tool', {}, T0 + 91 * DAY);
    expect(readFileSync(historyFile('changes.jsonl'), 'utf8')).toBe('');
    expect(JSON.parse(readFileSync(historyFile('pruned.json'), 'utf8')).at).toBe(T0 + 91 * DAY);
  });

  it('makes the whole change of a file uncertain when only the text before the write is known', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nX\n');
    record('s1', 'tool', { 'MEMORY.md': 'A\n' }, T0 + 1000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: false, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(addedOf(rows[0])).toEqual(['X']);
  });

  it('keeps a row older than 90 days on disk until the daily prune is due', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nX\n');
    record('s1', 'tool', {}, T0 + 1000);
    // The write at 89.5 days is due for the daily prune (the last one was at T0) and prunes nothing: the row is 89.5 days old.
    // The write after it, 90 days in, is half a day after that prune, so it is not due and keeps the row on disk.
    put('MEMORY.md', 'A\nX\nZ\n');
    record('s1', 'tool', {}, T0 + 89.5 * DAY);
    put('MEMORY.md', 'A\nX\nZ\nW\n');
    record('s1', 'tool', {}, T0 + 90 * DAY + 2000);
    expect(readFileSync(historyFile('changes.jsonl'), 'utf8')).toContain(new Date(T0 + 1000).toISOString());
    expect(JSON.parse(readFileSync(historyFile('pruned.json'), 'utf8')).at).toBe(T0 + 89.5 * DAY);
  });

  it('hides a row older than 90 days from readChanges, and pruneChanges removes it from disk', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(readChanges(memory, T0 + 89 * DAY)).toHaveLength(1);
    expect(readChanges(memory, T0 + 91 * DAY)).toEqual([]);
    pruneChanges(memory, T0 + 91 * DAY);
    expect(readFileSync(historyFile('changes.jsonl'), 'utf8')).toBe('');
  });

  it('prune keeps the rows within 90 days and the lines that are not rows, in order', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    put('MEMORY.md', 'A\nZ\nW\n');
    record('s1', 'tool', {}, T0 + 60 * DAY);
    writeFileSync(historyFile('changes.jsonl'), `${readFileSync(historyFile('changes.jsonl'), 'utf8')}not a row\n`);
    pruneChanges(memory, T0 + 91 * DAY);
    const lines = readFileSync(historyFile('changes.jsonl'), 'utf8').split('\n').filter((line) => line !== '');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).at).toBe(new Date(T0 + 60 * DAY).toISOString());
    expect(lines[1]).toBe('not a row');
  });

  it('prunes on a call with no new change at most once a day', () => {
    const first = T0 + 91 * DAY;
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    // The first call without a new change prunes: the row of T0 + 1000 is 91 days old then.
    record('s1', 'tool', {}, first);
    expect(JSON.parse(readFileSync(historyFile('pruned.json'), 'utf8')).at).toBe(first);
    expect(readFileSync(historyFile('changes.jsonl'), 'utf8')).toBe('');
    // A row that is old but written behind the module's back stays until a day has passed.
    const old = JSON.stringify({ id: 'old00000', at: new Date(T0).toISOString(), session: 's0', certain: true, event: 'tool', files: [] });
    writeFileSync(historyFile('changes.jsonl'), `${old}\n`);
    record('s1', 'tool', {}, first + 60 * 60 * 1000);
    expect(readFileSync(historyFile('changes.jsonl'), 'utf8')).toContain('"id":"old00000"');
    record('s1', 'tool', {}, first + 25 * 60 * 60 * 1000);
    expect(readFileSync(historyFile('changes.jsonl'), 'utf8')).toBe('');
  });

  it('takes a file that was too large and is back under the limit as its state, with no create row', () => {
    put('other.md', 'O\n');
    put('MEMORY.md', 'A\n'.repeat(140_000));
    record('s1', 'start');
    put('MEMORY.md', 'small\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(rowsOf()).toEqual([]);
    expect(JSON.parse(readFileSync(historyFile('texts.json'), 'utf8'))['MEMORY.md']).toBe('small\n');
    put('MEMORY.md', 'small\nmore\n');
    record('s1', 'tool', {}, T0 + 2000);
    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: false, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(addedOf(rows[0])).toEqual(['more']);
  });
});

describe('textAfterWrite', () => {
  it('is the content of a Write', () => {
    expect(textAfterWrite('Write', { content: 'B\n' }, null)).toBe('B\n');
    expect(textAfterWrite('Write', {}, 'A\n')).toBeUndefined();
  });

  it('replaces the first old_string with new_string, taking new_string as it is', () => {
    expect(textAfterWrite('Edit', { old_string: 'X', new_string: '$& $$' }, 'A\nX\nX\n')).toBe('A\n$& $$\nX\n');
  });

  it('replaces every occurrence with replace_all', () => {
    expect(textAfterWrite('Edit', { old_string: 'X', new_string: 'Q', replace_all: true }, 'X X')).toBe('Q Q');
  });

  it('is undefined when old_string is empty or not in the text, or the text before is not a string', () => {
    expect(textAfterWrite('Edit', { old_string: '', new_string: 'Q' }, 'A')).toBeUndefined();
    expect(textAfterWrite('Edit', { old_string: 'nope', new_string: 'Q' }, 'A')).toBeUndefined();
    expect(textAfterWrite('Edit', { old_string: 'A', new_string: 'Q' }, undefined)).toBeUndefined();
    expect(textAfterWrite('Edit', { old_string: 'A', new_string: 'Q' }, null)).toBeUndefined();
  });

  it('takes the line break after old_string too when new_string is empty and the text has one there', () => {
    expect(textAfterWrite('Edit', { old_string: '- never push', new_string: '' }, '# Rules\n- keep A\n- never push\n- keep C\n')).toBe('# Rules\n- keep A\n- keep C\n');
    expect(textAfterWrite('Edit', { old_string: 'X', new_string: '', replace_all: true }, 'X\nK\nX\n')).toBe('K\n');
  });

  it('takes no extra line break when old_string ends with one, new_string is not empty, or the text has none after it', () => {
    expect(textAfterWrite('Edit', { old_string: 'K\n', new_string: '' }, 'K\nL\n')).toBe('L\n');
    expect(textAfterWrite('Edit', { old_string: 'K', new_string: '' }, 'K')).toBe('');
    expect(textAfterWrite('Edit', { old_string: 'K', new_string: 'Q' }, 'K\nL\n')).toBe('Q\nL\n');
  });
});
