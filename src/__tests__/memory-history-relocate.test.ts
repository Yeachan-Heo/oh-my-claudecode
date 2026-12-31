// Memory history of a relocated project: the merge of two histories, and the one row a relocate records and undo takes back.
// OMC_HOME and CLAUDE_CONFIG_DIR point into a temporary directory.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryChangesUndoCommand, type MemoryChangesScope } from '../cli/commands/memory-changes.js';
import { historyDirOf, mergeHistory, readChanges, recordMemoryChanges } from '../../scripts/lib/memory-history.mjs';

type Row = ReturnType<typeof readChanges>[number];

const HOUR = 60 * 60 * 1000;
const KEYS = ['OMC_HOME', 'CLAUDE_CONFIG_DIR'] as const;
const saved: Record<string, string | undefined> = {};
let box: string;
let oldMemory: string;
let memory: string;
let now: number;

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  box = mkdtempSync(join(tmpdir(), 'omc-memory-relocate-'));
  oldMemory = join(box, 'config', 'projects', 'old', 'memory');
  memory = join(box, 'config', 'projects', 'new', 'memory');
  mkdirSync(oldMemory, { recursive: true });
  mkdirSync(memory, { recursive: true });
  mkdirSync(join(box, 'project'), { recursive: true });
  process.env.OMC_HOME = join(box, 'omc');
  process.env.CLAUDE_CONFIG_DIR = join(box, 'config');
  now = Date.now();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
  rmSync(box, { recursive: true, force: true });
});

// A row of a history file, `hoursAgo` hours before the test started. It creates one file named after the row.
function rowAt(id: string, hoursAgo: number): Row {
  return {
    id,
    at: new Date(now - hoursAgo * HOUR).toISOString(),
    session: 's1',
    certain: true,
    event: 'tool',
    files: [{ name: `${id}.md`, kind: 'create', text: `${id}\n` }],
  };
}

// Writes the rows as the lines of the history of `memoryDir`, in the order given.
function writeHistory(memoryDir: string, rows: Row[]): void {
  const dir = historyDirOf(memoryDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'changes.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
}

function idsOf(memoryDir: string): string[] {
  return readChanges(memoryDir, now).map((row) => row.id);
}

describe('mergeHistory', () => {
  it('merges the rows of both histories once each, oldest first', () => {
    writeHistory(oldMemory, [rowAt('a', 5), rowAt('c', 1)]);
    writeHistory(memory, [rowAt('b', 3), rowAt('c', 1)]);

    mergeHistory(oldMemory, memory);

    expect(idsOf(memory)).toEqual(['a', 'b', 'c']);
  });

  it('leaves the old history as it was', () => {
    writeHistory(oldMemory, [rowAt('a', 5), rowAt('c', 1)]);
    writeHistory(memory, [rowAt('b', 3)]);
    const oldDir = historyDirOf(oldMemory);
    const before = readFileSync(join(oldDir, 'changes.jsonl'), 'utf8');
    const entriesBefore = readdirSync(oldDir).sort();

    mergeHistory(oldMemory, memory);

    expect(readFileSync(join(oldDir, 'changes.jsonl'), 'utf8')).toBe(before);
    expect(readdirSync(oldDir).sort()).toEqual(entriesBefore);
    expect(idsOf(oldMemory)).toEqual(['a', 'c']);
  });

  it('holds the merged rows to the row limit, dropping the oldest', () => {
    const current = Array.from({ length: 1000 }, (_, i) => rowAt(`n${i}`, i + 1));
    writeHistory(memory, current);
    writeHistory(oldMemory, [rowAt('old', 1500)]);

    mergeHistory(oldMemory, memory);

    const ids = idsOf(memory);
    expect(ids).toHaveLength(1000);
    expect(ids).not.toContain('old');
    expect(ids[0]).toBe('n999');
    expect(ids.at(-1)).toBe('n0');
  });

  it('copies the rows into a new history when the new memory has none', () => {
    writeHistory(oldMemory, [rowAt('a', 5)]);

    mergeHistory(oldMemory, memory);

    expect(idsOf(memory)).toEqual(['a']);
    expect(idsOf(oldMemory)).toEqual(['a']);
  });

  it('creates nothing when the old memory has no history', () => {
    mergeHistory(oldMemory, memory);

    expect(existsSync(historyDirOf(memory))).toBe(false);
  });
});

describe('the relocate row', () => {
  // The memory of the new path after `omc memory relocate` copied two files and merged MEMORY.md: the baseline is taken
  // first, then the files are written, then one row records them with the text before and after each.
  function relocate(): void {
    writeFileSync(join(memory, 'MEMORY.md'), 'B\nC\n');
    recordMemoryChanges({ memoryDir: memory, sessionId: '', event: 'cli' });
    writeFileSync(join(memory, 'MEMORY.md'), 'B\nC\nA\n');
    writeFileSync(join(memory, 'x.md'), 'X\n');
    writeFileSync(join(memory, 'y.md'), 'Y\n');
    recordMemoryChanges({
      memoryDir: memory,
      sessionId: '',
      event: 'relocate',
      own: {
        'MEMORY.md': { before: 'B\nC\n', after: 'B\nC\nA\n' },
        'x.md': { before: null, after: 'X\n' },
        'y.md': { before: null, after: 'Y\n' },
      },
    });
  }

  const scope = (): MemoryChangesScope => ({
    project: join(box, 'project'),
    env: { CLAUDE_CODE_PROJECT_DIR_NAME: 'new', OMC_MEMORY_HISTORY: '1' },
  });

  it('is one certain row naming every copied and merged file', () => {
    relocate();

    const rows = readChanges(memory);
    expect(rows).toHaveLength(1);
    expect(rows[0].event).toBe('relocate');
    expect(rows[0].certain).toBe(true);
    expect(rows[0].files.map((file) => file.name)).toEqual(['MEMORY.md', 'x.md', 'y.md']);
  });

  it('is taken back by undo: the copied files go and MEMORY.md gets its text back', async () => {
    relocate();
    const [row] = readChanges(memory);

    expect(await memoryChangesUndoCommand(row.id, scope())).toBe(0);

    expect(existsSync(join(memory, 'x.md'))).toBe(false);
    expect(existsSync(join(memory, 'y.md'))).toBe(false);
    expect(readFileSync(join(memory, 'MEMORY.md'), 'utf8')).toBe('B\nC\n');
  });
});
