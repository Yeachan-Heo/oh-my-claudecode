// Memory history: baseline, certain and uncertain rows, limits, the lock, corrupt files and file modes.
// OMC_HOME and CLAUDE_CONFIG_DIR point into a temporary directory; time is passed as `now`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMemoryChanges, historyDirOf, memoryHistoryOn, readChanges, recordMemoryChanges } from '../../scripts/lib/memory-history.mjs';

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

function record(sessionId: string, event: 'start' | 'tool', own?: Record<string, string | null>, now = T0): void {
  recordMemoryChanges({ memoryDir: memory, sessionId, event, own, now });
}

function historyFile(name: string): string {
  return join(historyDirOf(memory), name);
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
    expect(readChanges(memory)).toEqual([]);
    expect(existsSync(historyFile('index.json'))).toBe(true);
  });

  it('writes one create row for the first file of a memory that did not exist', () => {
    record('s1', 'start');
    put('MEMORY.md', 'A\n');
    record('s1', 'tool', { 'MEMORY.md': null }, T0 + 1000);
    const rows = readChanges(memory);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: true, session: 's1', event: 'tool', files: [{ name: 'MEMORY.md', kind: 'create', text: 'A\n' }] });
  });

  it('splits an outside change and the edit that follows it into an uncertain and a certain row', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nX\n');
    put('MEMORY.md', 'A\nX\nY\n');
    record('s1', 'tool', { 'MEMORY.md': 'A\nX\n' }, T0 + 1000);
    const [outside, edit] = readChanges(memory);
    expect(outside).toMatchObject({ certain: false, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    expect(outside.files[0]).toMatchObject({ hunks: expect.any(Array) });
    expect(edit).toMatchObject({ certain: true, event: 'tool', files: [{ name: 'MEMORY.md', kind: 'edit' }] });
    const added = (row: typeof outside) => row.files.flatMap((file) => (file.kind === 'edit' ? file.hunks.flatMap((hunk) => hunk.added) : []));
    expect(added(outside)).toEqual(['X']);
    expect(added(edit)).toEqual(['Y']);
  });

  it('writes one uncertain row for a change that came without originalFile', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    const rows = readChanges(memory);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: false, files: [{ name: 'MEMORY.md', kind: 'edit' }] });
  });

  it('writes a separate uncertain row for another .md file changed outside the author', () => {
    put('MEMORY.md', 'A\n');
    put('b.md', '1\n');
    record('s1', 'start');
    put('b.md', '2\n');
    record('s1', 'tool', {}, T0 + 1000);
    const rows = readChanges(memory);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ certain: false, files: [{ name: 'b.md', kind: 'edit' }] });
  });

  it('writes a delete row with the full text of a removed file, and nothing when the whole directory goes', () => {
    put('MEMORY.md', 'A\n');
    put('b.md', 'B\n');
    record('s1', 'start');
    rmSync(join(memory, 'b.md'));
    record('s1', 'tool', {}, T0 + 1000);
    expect(readChanges(memory)[0]).toMatchObject({ files: [{ name: 'b.md', kind: 'delete', text: 'B\n' }] });
    rmSync(memory, { recursive: true, force: true });
    record('s1', 'tool', {}, T0 + 2000);
    expect(readChanges(memory)).toHaveLength(1);
  });

  it('writes nothing when only the modified line of the header changed, but refreshes the stored text', () => {
    put('MEMORY.md', '---\nname: x\nmodified: 2026-01-01\n---\nA\n');
    record('s1', 'start');
    put('MEMORY.md', '---\nname: x\nmodified: 2026-12-31\n---\nA\n');
    record('s1', 'tool', {}, T0 + 1000);
    expect(readChanges(memory)).toEqual([]);
    const texts = JSON.parse(readFileSync(historyFile('texts.json'), 'utf8'));
    expect(texts['MEMORY.md']).toContain('modified: 2026-12-31');
  });

  it('keeps a row small: one added line in a 20 KB file', () => {
    const body = 'line of memory text\n'.repeat(1000);
    put('MEMORY.md', body);
    record('s1', 'start');
    put('MEMORY.md', `${body}new line\n`);
    record('s1', 'tool', {}, T0 + 1000);
    const rows = readChanges(memory);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]).length).toBeLessThan(1024);
  });

  it('drops a row older than 90 days on the next write', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\nZ\n');
    record('s1', 'tool', {}, T0 + 1000);
    put('MEMORY.md', 'A\nZ\nW\n');
    record('s1', 'tool', {}, T0 + 91 * DAY);
    const rows = readChanges(memory);
    expect(rows).toHaveLength(1);
    expect(rows[0].at).toBe(new Date(T0 + 91 * DAY).toISOString());
  });

  it('does not change the rows when a late writer hands over the same change to applyMemoryChanges', () => {
    put('MEMORY.md', 'A\n');
    record('s2', 'start');
    put('MEMORY.md', 'A\nX\nY\n');
    record('s2', 'tool', { 'MEMORY.md': 'A\n' }, T0 + 1000);
    expect(readChanges(memory)).toHaveLength(1);
    applyMemoryChanges({ memoryDir: memory, sessionId: 's2', event: 'tool', own: { 'MEMORY.md': 'A\nX\n' }, now: T0 + 2000 });
    const rows = readChanges(memory);
    expect(rows).toHaveLength(1);
    const added = rows[0].files.flatMap((file) => (file.kind === 'edit' ? file.hunks.flatMap((hunk) => hunk.added) : []));
    expect(added).toEqual(['X', 'Y']);
    const texts = JSON.parse(readFileSync(historyFile('texts.json'), 'utf8'));
    expect(texts['MEMORY.md']).toBe('A\nX\nY\n');
  });

  it('keeps the previous index entry of a file over 256 KiB and writes no row for it', () => {
    put('MEMORY.md', 'A\n');
    record('s1', 'start');
    put('MEMORY.md', 'A\n'.repeat(140_000));
    record('s1', 'tool', {}, T0 + 1000);
    expect(readChanges(memory)).toEqual([]);
    const index = JSON.parse(readFileSync(historyFile('index.json'), 'utf8'));
    expect(index.files['MEMORY.md'].size).toBe(2);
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
    const rows = readChanges(memory);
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
    expect(readChanges(memory)).toHaveLength(1);
    writeFileSync(historyFile('index.json'), '{not json');
    expect(() => record('s1', 'tool', {}, T0 + 2000)).not.toThrow();
    expect(readChanges(memory)).toHaveLength(1);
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
    const rows = readChanges(memory);
    expect(rows).toHaveLength(2);
    expect(rows[1].files[0]).toMatchObject({ name: 'MEMORY.md', kind: 'create' });
    expect(readFileSync(changes, 'utf8')).toContain('not a row\n');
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
    expect(readChanges(memory)).toHaveLength(1);
    expect(readChanges(join(real, 'projects', 'p', 'memory'))).toHaveLength(1);
    expect(readdirSync(join(process.env.OMC_HOME ?? '', 'state', 'claude-memory-history'))).toHaveLength(1);
  });
});
