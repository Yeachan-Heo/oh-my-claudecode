/**
 * Tests for `omc memory changes`: the list, --show, --undo and --clear over the history of Claude Code's memory files.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  memoryChangesClearCommand,
  memoryChangesListCommand,
  memoryChangesShowCommand,
  memoryChangesUndoCommand,
  type MemoryChangesScope,
} from '../memory-changes.js';
import { historyDirOf, readChanges, recordMemoryChanges } from '../../../../scripts/lib/memory-history.mjs';

const lockMode = vi.hoisted(() => ({ mode: 'real' as 'real' | 'busy' | 'callback-ran' }));
const writeFailure = vi.hoisted(() => ({ name: null as string | null }));
const historyFailure = vi.hoisted(() => ({ onUndo: false }));

vi.mock('../../../../scripts/lib/state-lock.mjs', async (importOriginal) => {
  // @ts-expect-error Hook runtime source is intentionally JavaScript-only.
  const actual = await importOriginal<typeof import('../../../../scripts/lib/state-lock.mjs')>();
  return {
    ...actual,
    withStateFileLockSync: (filePath: string, callback: () => void, ...rest: unknown[]) => {
      if (lockMode.mode === 'real') return actual.withStateFileLockSync(filePath, callback, ...rest);
      if (lockMode.mode === 'busy') return { acquired: false, value: undefined };
      callback();
      return { acquired: false, value: undefined, callbackRan: true };
    },
  };
});

vi.mock('../../../../scripts/lib/memory-history.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../scripts/lib/memory-history.mjs')>();
  return {
    ...actual,
    recordMemoryChanges: (input: Parameters<typeof actual.recordMemoryChanges>[0]) => {
      if (historyFailure.onUndo && input.event === 'undo') throw new Error('disk full');
      return actual.recordMemoryChanges(input);
    },
  };
});

vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (filePath: string, content: string | Uint8Array) => {
      if (writeFailure.name !== null && basenameOf(filePath) === writeFailure.name) throw new Error('disk full');
      return actual.atomicWriteFileSync(filePath, content);
    },
  };
});

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

const PROJECT_ENV = { CLAUDE_CODE_PROJECT_DIR_NAME: 'proj' };
const ON_ENV = { ...PROJECT_ENV, OMC_MEMORY_HISTORY: '1' };

let root: string;
let memoryDir: string;
let stdout: string[];
let stderr: string[];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function scopeOf(extra: MemoryChangesScope = {}): MemoryChangesScope {
  return { project: join(root, 'project'), env: ON_ENV, ...extra };
}

function writeMemory(name: string, text: string): void {
  writeFileSync(join(memoryDir, name), text);
}

function readMemory(name: string): string {
  return readFileSync(join(memoryDir, name), 'utf8');
}

// The memory baseline the first hook takes; changes after it are what the tests record.
function baseline(): void {
  recordMemoryChanges({ memoryDir, sessionId: '', event: 'start' });
}

// Writes memory files the way a session's Write or Edit does, and records them with the text before and after the write.
function sessionWrite(session: string, files: Record<string, string>): void {
  const own: Record<string, { before: string | null; after: string }> = {};
  for (const [name, text] of Object.entries(files)) {
    const path = join(memoryDir, name);
    own[name] = { before: existsSync(path) ? readFileSync(path, 'utf8') : null, after: text };
    writeFileSync(path, text);
  }
  recordMemoryChanges({ memoryDir, sessionId: session, event: 'tool', own });
}

// Writes a memory file that no session wrote: the record sees it as a change nobody noticed.
function outsideWrite(name: string, text: string): void {
  writeFileSync(join(memoryDir, name), text);
  recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });
}

// The id of the last recorded change of a session.
function idOf(session: string): string {
  const rows = readChanges(memoryDir).filter((row) => row.session === session);
  const last = rows[rows.length - 1];
  if (last === undefined) throw new Error(`no change of session ${session}`);
  return last.id;
}

function stdoutText(): string {
  return stdout.join('\n');
}

function stderrText(): string {
  return stderr.join('\n');
}

beforeEach(() => {
  root = mkdtempSync(join(os.tmpdir(), 'memory-changes-'));
  setEnv('OMC_HOME', join(root, 'omc-home'));
  setEnv('CLAUDE_CONFIG_DIR', join(root, 'config'));
  memoryDir = join(root, 'config', 'projects', 'proj', 'memory');
  mkdirSync(memoryDir, { recursive: true });
  mkdirSync(join(root, 'project'), { recursive: true });
  lockMode.mode = 'real';
  writeFailure.name = null;
  historyFailure.onUndo = false;
  stdout = [];
  stderr = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedEnv)) setEnv(name, value);
  for (const name of Object.keys(savedEnv)) delete savedEnv[name];
});

describe('omc memory changes --undo', () => {
  it('takes one session change back and keeps the later one', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    sessionWrite('s2', { 'MEMORY.md': 'A\nB\nC\n' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nC\n');
  });

  it('keeps a line that nobody recorded when it takes back an Edit', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    outsideWrite('MEMORY.md', 'A\nX\n');
    sessionWrite('s1', { 'MEMORY.md': 'A\nX\nY\n' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nX\n');
  });

  it('writes nothing when one of two files conflicts', async () => {
    writeMemory('MEMORY.md', 'M\n');
    writeMemory('a.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'a.md': 'A\nB\n', 'MEMORY.md': 'M\nN\n' });
    outsideWrite('a.md', 'A\nZ\n');
    const before = { memory: readMemory('MEMORY.md'), a: readMemory('a.md') };

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(1);
    expect(readMemory('MEMORY.md')).toBe(before.memory);
    expect(readMemory('a.md')).toBe(before.a);
    expect(stderrText()).toContain('later changes touch the same lines of a.md');
    expect(stderrText()).toContain('Nothing was changed.');
  });

  it('refuses a change with a later conflict, and --show prints every removed line', async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `L${index + 1}`);
    writeMemory('topic.md', ['H', ...lines, 'T', ''].join('\n'));
    baseline();
    sessionWrite('s1', { 'topic.md': 'H\nT\n' });
    const id = idOf('s1');

    expect(await memoryChangesListCommand(scopeOf())).toBe(0);
    expect(stdoutText()).toContain(`     25 more lines: omc memory changes --show ${id}`);

    outsideWrite('topic.md', 'R\n');
    const before = readMemory('topic.md');
    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(readMemory('topic.md')).toBe(before);
    expect(stderrText()).toContain('later changes touch the same lines of topic.md');

    stdout = [];
    expect(await memoryChangesShowCommand(id, scopeOf())).toBe(0);
    for (const line of lines) expect(stdout).toContain(`     - ${line}`);
  });

  it('puts the lines of a removed block at the end of MEMORY.md when a later change took their place', async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `L${index + 1}`);
    writeMemory('MEMORY.md', ['H', ...lines, 'T', ''].join('\n'));
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'H\nT\n' });
    outsideWrite('MEMORY.md', 'R\n');

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe(['R', ...lines, ''].join('\n'));
    expect(stdoutText()).toContain('lines that had no place left went to the end of MEMORY.md');
  });

  it('puts back the modified field as it is now when it undoes a topic file', async () => {
    writeMemory('feedback.md', '---\nname: f\nmodified: 2026-01-01\n---\nBody A\n');
    baseline();
    sessionWrite('s1', { 'feedback.md': '---\nname: f\nmodified: 2026-01-01\n---\nBody A\nRule B\n' });
    outsideWrite('feedback.md', '---\nname: f\nmodified: 2026-02-02\n---\nBody A\nRule B\n');

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('feedback.md')).toBe('---\nname: f\nmodified: 2026-02-02\n---\nBody A\n');
  });

  it('refuses a second undo of the same change, and undoes the undo like any change', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const id = idOf('s1');

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(stderrText()).toContain(`change ${id} is already undone`);

    const undoRow = readChanges(memoryDir).find((row) => row.undoes === id);
    if (undoRow === undefined) throw new Error('no undo row');
    expect(await memoryChangesUndoCommand(undoRow.id, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nB\n');

    // The undo of the undo puts the line back, and it and the undo it takes back cancel each other: nothing later blocks
    // the change, so it is taken back too.
    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\n');
  });

  it('puts the first file back when writing the second one fails', async () => {
    writeMemory('MEMORY.md', 'M\n');
    writeMemory('a.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'M\nN\n', 'a.md': 'A\nB\n' });
    writeFailure.name = 'a.md';

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(1);
    expect(readMemory('MEMORY.md')).toBe('M\nN\n');
    expect(readMemory('a.md')).toBe('A\nB\n');
    expect(stderrText()).toContain('could not write a.md; the memory was put back as it was');
  });

  it('reports busy and changes nothing when another process holds the lock', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });

    lockMode.mode = 'busy';
    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(1);
    expect(readMemory('MEMORY.md')).toBe('A\nB\n');
    expect(stderrText()).toContain('another session is writing the memory history; run the command again');
  });

  it('reports the undo that ran when the lock was not released cleanly', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const id = idOf('s1');

    lockMode.mode = 'callback-ran';
    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\n');
    expect(stdoutText()).toContain(`Undid change ${id}: MEMORY.md`);
  });

  it('restores a file that a session created when it still holds only that text', async () => {
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\n' });
    sessionWrite('s2', { 'MEMORY.md': 'A\nB\n' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('B\n');
  });

  it('refuses to undo the creation of a file that a later change has added to', async () => {
    baseline();
    sessionWrite('s1', { 'x.md': 'A\n' });
    sessionWrite('s2', { 'x.md': 'A\nB\n' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(1);
    expect(readMemory('x.md')).toBe('A\nB\n');
  });

  it('records the undo as a certain row that names the change it takes back', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    outsideWrite('MEMORY.md', 'A\nB\nX\n');
    const id = idOf('s1');

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nX\n');
    const undoRows = readChanges(memoryDir).filter((row) => row.undoes === id);
    expect(undoRows).toHaveLength(1);
    expect(undoRows[0]).toMatchObject({ certain: true, event: 'undo' });
    // The outside line X is not part of the undo: it stays in its own uncertain row.
    expect(undoRows[0]?.files).toEqual([
      { name: 'MEMORY.md', kind: 'edit', hunks: [{ at: 1, prev: 'A', removed: ['B'], added: [], next: 'X' }] },
    ]);
  });

  it('records the removal of a file the undo deletes as a certain row', async () => {
    baseline();
    sessionWrite('s1', { 'x.md': 'A\n' });
    const id = idOf('s1');

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(existsSync(join(memoryDir, 'x.md'))).toBe(false);
    const undoRows = readChanges(memoryDir).filter((row) => row.undoes === id);
    expect(undoRows).toHaveLength(1);
    expect(undoRows[0]).toMatchObject({
      certain: true,
      event: 'undo',
      files: [{ name: 'x.md', kind: 'delete', text: 'A\n' }],
    });
  });

  it('takes a created MEMORY.md back when lines were written above and below its block', async () => {
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    outsideWrite('MEMORY.md', 'X\nA\nB\nY\n');

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('X\nY\n');
  });

  it('takes a created MEMORY.md back at its own place when its lines occur again', async () => {
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    outsideWrite('MEMORY.md', 'A\nB\nX\nA\nB\n');

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('X\nA\nB\n');
  });

  it('undoes a change of two files with one undo row, which undoes both back', async () => {
    writeMemory('MEMORY.md', 'M\n');
    writeMemory('a.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'a.md': 'A\nB\n', 'MEMORY.md': 'M\nN\n' });
    const first = idOf('s1');

    expect(await memoryChangesUndoCommand(first, scopeOf())).toBe(0);
    const undoRows = readChanges(memoryDir).filter((row) => row.undoes === first);
    expect(undoRows).toHaveLength(1);
    expect(undoRows[0]?.event).toBe('undo');
    expect(undoRows[0]?.files).toHaveLength(2);
    expect(readMemory('a.md')).toBe('A\n');
    expect(readMemory('MEMORY.md')).toBe('M\n');

    const undoId = undoRows[0]?.id ?? '';
    expect(await memoryChangesUndoCommand(undoId, scopeOf())).toBe(0);
    expect(readMemory('a.md')).toBe('A\nB\n');
    expect(readMemory('MEMORY.md')).toBe('M\nN\n');

    // The undo and the undo of it cancel each other, so the change is taken back from both files.
    expect(await memoryChangesUndoCommand(first, scopeOf())).toBe(0);
    expect(readMemory('a.md')).toBe('A\n');
    expect(readMemory('MEMORY.md')).toBe('M\n');
  });

  it('says nothing was written when the memory already holds the text from before the change', async () => {
    baseline();
    sessionWrite('s1', { 'x.md': 'A\n' });
    const id = idOf('s1');
    unlinkSync(join(memoryDir, 'x.md'));
    recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(stdoutText()).toContain(`The memory already holds the text from before change ${id}; nothing was written.`);
    expect(stdoutText()).not.toContain('Undid change');
    expect(existsSync(join(memoryDir, 'x.md'))).toBe(false);
    expect(readChanges(memoryDir).some((row) => row.event === 'undo')).toBe(false);
  });

  it('puts the time of the undo in place of the masked modified field of a restored file', async () => {
    const text = '---\nname: f\nmodified: 2026-01-01\n---\nBody A\n';
    writeMemory('feedback.md', text);
    baseline();
    unlinkSync(join(memoryDir, 'feedback.md'));
    recordMemoryChanges({ memoryDir, sessionId: 's1', event: 'tool', own: { 'feedback.md': text } });
    const id = idOf('s1');

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    const restored = readMemory('feedback.md');
    expect(restored).not.toContain('modified: *');
    expect(restored).toMatch(/^---\nname: f\nmodified: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n---\nBody A\n$/);
  });

  it('says the files are restored when the undo cannot be written to the history', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const id = idOf('s1');

    historyFailure.onUndo = true;
    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(readMemory('MEMORY.md')).toBe('A\n');
    expect(stderrText()).toContain(
      `change ${id} was undone in MEMORY.md; the files are restored, but the history was not written: disk full`,
    );
  });

  it('refuses a conflicting undo and leaves the file, its modified field included, as it is', async () => {
    writeMemory('feedback.md', '---\nname: f\nmodified: 2026-01-01\n---\nBody A\n');
    baseline();
    sessionWrite('s1', { 'feedback.md': '---\nname: f\nmodified: 2026-01-01\n---\nBody A\nRule B\n' });
    outsideWrite('feedback.md', '---\nname: f\nmodified: 2026-02-02\n---\nBody A\nRule X\n');

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(1);
    expect(readMemory('feedback.md')).toBe('---\nname: f\nmodified: 2026-02-02\n---\nBody A\nRule X\n');
    expect(stderrText()).toContain('later changes touch the same lines of feedback.md');
  });

  it('refuses --json with --undo and changes nothing', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf({ json: true }))).toBe(1);
    expect(readMemory('MEMORY.md')).toBe('A\nB\n');
    expect(stderrText()).toBe('--json cannot be used with --undo.');
  });

  it('refuses to undo an edit of a file that a later change deleted', async () => {
    writeMemory('x.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'x.md': 'A\nB\n' });
    unlinkSync(join(memoryDir, 'x.md'));
    recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(1);
    expect(existsSync(join(memoryDir, 'x.md'))).toBe(false);
    expect(stderrText()).toContain('later changes touch the same lines of x.md');
  });

  it('leaves a file that a later change deleted and wrote again with other text as it is', async () => {
    writeMemory('x.md', 'A\nB\n');
    baseline();
    sessionWrite('s1', { 'x.md': 'A\n' });
    const id = idOf('s1');
    unlinkSync(join(memoryDir, 'x.md'));
    recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });
    writeMemory('x.md', 'B\n');
    recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(readMemory('x.md')).toBe('B\n');
    expect(stderrText()).toContain('later changes touch the same lines of x.md');
  });

  it('refuses an undo whose saved hunks have no index, and writes nothing', async () => {
    writeMemory('MEMORY.md', 'A\nB\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\n' });
    const id = idOf('s1');
    const file = join(historyDirOf(memoryDir), 'changes.jsonl');
    const rows = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const row = JSON.parse(line);
        for (const change of row.files) for (const hunk of change.hunks ?? []) delete hunk.at;
        return JSON.stringify(row);
      });
    writeFileSync(file, `${rows.join('\n')}\n`);

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(readMemory('MEMORY.md')).toBe('A\n');
    expect(stderrText()).toContain('the saved history of MEMORY.md does not match its text now');
  });

  it('takes an earlier edit back after an undo brings back the file that a later change deleted', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const edit = idOf('s1');
    unlinkSync(join(memoryDir, 'MEMORY.md'));
    recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });
    const rows = readChanges(memoryDir);
    const deletion = rows[rows.length - 1]?.id ?? '';

    expect(await memoryChangesUndoCommand(deletion, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nB\n');
    expect(await memoryChangesUndoCommand(edit, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\n');
  });

  it('keeps a body line that reads modified: * when another change is taken back', async () => {
    const head = '---\nname: f\nmodified: 2026-01-01\n---\nBody A\nmodified: *\n';
    writeMemory('feedback.md', head);
    baseline();
    sessionWrite('s1', { 'feedback.md': `${head}Rule B\n` });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('feedback.md')).toBe(head);
  });

  it('takes back a removal at the end of a file whose text ends after a blank line', async () => {
    writeMemory('MEMORY.md', '# R\n\n## Old\n- x');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': '# R\n' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('# R\n\n## Old\n- x');
  });

  it('takes an insertion back when a later change adds a blank line at its start', async () => {
    writeMemory('MEMORY.md', '# R\n## S\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': '# R\n\n## N\n## S\n' });
    outsideWrite('MEMORY.md', '# R\n\n\n## N\n## S\n');

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('# R\n\n## S\n');
  });

  it('refuses to take a removal back when the line after it is not the one it was written before', async () => {
    writeMemory('MEMORY.md', 'A\nB\nC\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nC\n' });
    const id = idOf('s1');
    // The row of the outside change is lost from the history, so the text is not the one the history has.
    outsideWrite('MEMORY.md', 'A\nX\nC\n');
    const changes = join(historyDirOf(memoryDir), 'changes.jsonl');
    writeFileSync(
      changes,
      readFileSync(changes, 'utf8')
        .split('\n')
        .filter((line) => line === '' || JSON.parse(line).event !== 'cli')
        .join('\n'),
    );

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(readMemory('MEMORY.md')).toBe('A\nX\nC\n');
    expect(stderrText()).toContain('the saved history of MEMORY.md does not match its text now');
  });

  it('refuses to undo a file over 256 KiB and says why', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const id = idOf('s1');
    const big = `A\nB\n${'x'.repeat(300_000)}\n`;
    writeFileSync(join(memoryDir, 'MEMORY.md'), big);

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(readMemory('MEMORY.md')).toBe(big);
    expect(stderrText()).toContain('MEMORY.md is larger than 256 KiB');
  });

  it('names the later change to undo first, and taking it back lets the change be taken back', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const id = idOf('s1');
    outsideWrite('MEMORY.md', 'A\nZZ\n');
    const rows = readChanges(memoryDir);
    const laterId = rows[rows.length - 1]?.id ?? '';

    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(1);
    expect(stderrText()).toContain(`Undo ${laterId} first: omc memory changes --undo ${laterId}.`);
    expect(readMemory('MEMORY.md')).toBe('A\nZZ\n');

    expect(await memoryChangesUndoCommand(laterId, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nB\n');
    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\n');
  });

  it('takes a change back when the later changes that touch its lines were all taken back, nested', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const id = idOf('s1');
    outsideWrite('MEMORY.md', 'A\nZZ\n');
    const first = readChanges(memoryDir).at(-1)?.id ?? '';
    outsideWrite('MEMORY.md', 'A\nQQ\n');
    const second = readChanges(memoryDir).at(-1)?.id ?? '';

    expect(await memoryChangesUndoCommand(second, scopeOf())).toBe(0);
    expect(await memoryChangesUndoCommand(first, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nB\n');
    expect(await memoryChangesUndoCommand(id, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\n');
  });

  it('takes the middle of three appends back, then the first, and keeps the last', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    sessionWrite('s2', { 'MEMORY.md': 'A\nB\nX\n' });
    sessionWrite('s3', { 'MEMORY.md': 'A\nB\nX\nZ\n' });

    expect(await memoryChangesUndoCommand(idOf('s2'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nB\nZ\n');
    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('A\nZ\n');
  });

  it('undoes an edit among repeated lines at its own place, and keeps the lines a later change wrote', async () => {
    // The edit changes 'o' to 'n' among lines that repeat, and the later changes write next to lines of the same text.
    writeMemory('MEMORY.md', 'H\n\nn\n\no\n\nx\n\nn\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'H\n\nn\n\nn\n\nx\n\nn\n' });
    const edit = idOf('s1');
    const head = 'q1\nq2\nq3\nq4\nq5\nq6\n';
    sessionWrite('s2', { 'MEMORY.md': `${head}H\n\nn\n\nn\n\nx\n\nn\n` });
    const prepend = idOf('s2');
    sessionWrite('s3', { 'MEMORY.md': `${head}H\n\nx\n\nn\n\nn\n\nx\n\nn\n` });

    expect(await memoryChangesUndoCommand(prepend, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('H\n\nx\n\nn\n\nn\n\nx\n\nn\n');
    expect(await memoryChangesUndoCommand(edit, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('H\n\nx\n\nn\n\no\n\nx\n\nn\n');
  });

  it('cancels a change with its undo only in the file the undo wrote', async () => {
    writeMemory('MEMORY.md', 'M\n');
    writeMemory('a.md', 'A\n');
    baseline();
    sessionWrite('s0', { 'MEMORY.md': 'M\nE\n' });
    const earlier = idOf('s0');
    sessionWrite('s1', { 'a.md': 'A\nB\n', 'MEMORY.md': 'M\nE\nN\n' });
    const both = idOf('s1');
    // A write nobody recorded takes the line N out of MEMORY.md, so the undo of the change does not write MEMORY.md.
    outsideWrite('MEMORY.md', 'M\nE\n');

    expect(await memoryChangesUndoCommand(both, scopeOf())).toBe(0);
    expect(readMemory('a.md')).toBe('A\n');
    expect(readMemory('MEMORY.md')).toBe('M\nE\n');
    const undoRows = readChanges(memoryDir).filter((row) => row.undoes === both);
    expect(undoRows.map((row) => row.files.map((change) => change.name))).toEqual([['a.md']]);

    // The write and the removal of MEMORY.md after the earlier change are later changes of it, so both count.
    expect(await memoryChangesUndoCommand(earlier, scopeOf())).toBe(0);
    expect(readMemory('MEMORY.md')).toBe('M\n');
  });

  it('puts the time of the undo in the modified field of the header, not in a line with the same text', async () => {
    writeMemory('feedback.md', '---\nname: modified: *\nmodified: 2026-01-01\n---\nBody A\n');
    baseline();
    unlinkSync(join(memoryDir, 'feedback.md'));
    recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });
    const rows = readChanges(memoryDir);
    const deletion = rows[rows.length - 1]?.id ?? '';

    expect(await memoryChangesUndoCommand(deletion, scopeOf())).toBe(0);
    const lines = readMemory('feedback.md').split('\n');
    expect(lines[1]).toBe('name: modified: *');
    expect(lines[2]).toMatch(/^modified: \d{4}-\d{2}-\d{2}T/);
  });

  it('reports an unknown change', async () => {
    baseline();
    expect(await memoryChangesUndoCommand('deadbeef', scopeOf())).toBe(1);
    expect(stderrText()).toContain('unknown change "deadbeef" (see: omc memory changes)');
  });

  it('refuses to undo while recording is off', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });

    expect(await memoryChangesUndoCommand(idOf('s1'), scopeOf({ env: PROJECT_ENV }))).toBe(1);
    expect(readMemory('MEMORY.md')).toBe('A\nB\n');
    expect(stderrText()).toContain('Recording is off. Set OMC_MEMORY_HISTORY=1 to turn it on.');
  });

  it('never writes or deletes a file the history names with .. outside the memory folder', async () => {
    const outside = join(memoryDir, '..', 'outside.md');
    writeFileSync(outside, 'X\n');
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    mkdirSync(historyDirOf(memoryDir), { recursive: true });
    const row = {
      id: '0badc0de',
      at: new Date().toISOString(),
      session: 's1',
      certain: true,
      event: 'tool',
      files: [{ name: '../outside.md', kind: 'create', text: 'X\n' }],
    };
    appendFileSync(join(historyDirOf(memoryDir), 'changes.jsonl'), `${JSON.stringify(row)}\n`);

    expect(await memoryChangesUndoCommand('0badc0de', scopeOf())).toBe(1);
    expect(readFileSync(outside, 'utf8')).toBe('X\n');
    expect(stderrText()).toContain('../outside.md is not a memory file of this project');
  });

  it.skipIf(process.platform === 'win32')('never writes a memory file that is a link', async () => {
    const target = join(root, 'target.md');
    writeFileSync(target, 'A\n');
    symlinkSync(target, join(memoryDir, 'note.md'));
    baseline();
    const row = {
      id: '0badc0de',
      at: new Date().toISOString(),
      session: 's1',
      certain: true,
      event: 'tool',
      files: [{ name: 'note.md', kind: 'create', text: 'A\n' }],
    };
    mkdirSync(historyDirOf(memoryDir), { recursive: true });
    appendFileSync(join(historyDirOf(memoryDir), 'changes.jsonl'), `${JSON.stringify(row)}\n`);

    expect(await memoryChangesUndoCommand('0badc0de', scopeOf())).toBe(1);
    expect(readFileSync(target, 'utf8')).toBe('A\n');
    expect(stderrText()).toContain('note.md is a link, not a plain file');
  });
});

describe('omc memory changes list', () => {
  it('prints an empty JSON list on stdout and the reason on stderr when the auto memory is off', async () => {
    expect(
      await memoryChangesListCommand(scopeOf({ env: { ...PROJECT_ENV, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, json: true })),
    ).toBe(0);
    expect(stdout).toEqual(['[]']);
    expect(stderr).toEqual(["Claude Code's auto memory is off for this project."]);
  });

  it('shows what is recorded and adds the switch line when nothing is recorded and recording is off', async () => {
    writeMemory('MEMORY.md', 'A\n');

    expect(await memoryChangesListCommand(scopeOf({ env: PROJECT_ENV }))).toBe(0);
    expect(stdout).toContain("No recorded changes of Claude's memory for this project.");
    expect(stdout).toContain('Recording is off. Set OMC_MEMORY_HISTORY=1 to turn it on.');
    expect(existsSync(historyDirOf(memoryDir))).toBe(false);
  });

  it('lists the recorded changes without the switch line when recording is off', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    const id = idOf('s1');

    expect(await memoryChangesListCommand(scopeOf({ env: PROJECT_ENV }))).toBe(0);
    expect(stdout).toContain(`${id}  ${readChanges(memoryDir)[0]?.at.replace(/\.\d+Z$/, 'Z')}  session s1`);
    expect(stdout).toContain('   MEMORY.md +1 -0');
    expect(stdout).toContain('     + B');
    expect(stdout.some((line) => line.includes('Recording is off'))).toBe(false);
  });
});

describe('omc memory changes --clear', () => {
  it('clears the history of the default folder when the auto memory is off', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });

    expect(await memoryChangesClearCommand(scopeOf({ env: { ...ON_ENV, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } }))).toBe(0);
    expect(existsSync(historyDirOf(memoryDir))).toBe(false);
    expect(stdoutText()).toContain("Removed the recorded changes of Claude's memory for this project.");
  });

  it('clears the history of the default folder when the settings name another folder', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });
    mkdirSync(join(root, 'project', '.claude'), { recursive: true });
    writeFileSync(
      join(root, 'project', '.claude', 'settings.json'),
      JSON.stringify({ autoMemoryDirectory: join(root, 'elsewhere') }),
    );

    expect(await memoryChangesClearCommand(scopeOf())).toBe(0);
    expect(existsSync(historyDirOf(memoryDir))).toBe(false);
  });

  it('refuses --json with --clear and keeps the history', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });

    expect(await memoryChangesClearCommand(scopeOf({ json: true }))).toBe(1);
    expect(existsSync(historyDirOf(memoryDir))).toBe(true);
    expect(stderrText()).toBe('--json cannot be used with --clear.');
  });

  it('deletes the recorded changes of this project only', async () => {
    writeMemory('MEMORY.md', 'A\n');
    baseline();
    sessionWrite('s1', { 'MEMORY.md': 'A\nB\n' });

    const other = join(root, 'config', 'projects', 'other', 'memory');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'MEMORY.md'), 'X\n');
    recordMemoryChanges({ memoryDir: other, sessionId: '', event: 'start' });
    writeFileSync(join(other, 'MEMORY.md'), 'X\nY\n');
    recordMemoryChanges({ memoryDir: other, sessionId: 's9', event: 'tool', own: { 'MEMORY.md': 'X\n' } });

    expect(await memoryChangesClearCommand(scopeOf())).toBe(0);
    expect(existsSync(historyDirOf(memoryDir))).toBe(false);
    expect(readChanges(other)).toHaveLength(1);
    expect(stdout).toContain("Removed the recorded changes of Claude's memory for this project.");
  });

  it('clears the folder the list reads when the user settings name another memory folder', async () => {
    const elsewhere = join(root, 'elsewhere', 'memory');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(root, 'config', 'settings.json'), JSON.stringify({ autoMemoryDirectory: elsewhere }));
    writeFileSync(join(elsewhere, 'MEMORY.md'), 'A\n');
    recordMemoryChanges({ memoryDir: elsewhere, sessionId: '', event: 'start' });
    writeFileSync(join(elsewhere, 'MEMORY.md'), 'A\nB\n');
    recordMemoryChanges({
      memoryDir: elsewhere,
      sessionId: 's1',
      event: 'tool',
      own: { 'MEMORY.md': { before: 'A\n', after: 'A\nB\n' } },
    });
    writeMemory('MEMORY.md', 'X\n');
    baseline();
    sessionWrite('s2', { 'MEMORY.md': 'X\nY\n' });

    expect(await memoryChangesListCommand(scopeOf())).toBe(0);
    expect(stdoutText()).toContain('     + B');

    stdout = [];
    expect(await memoryChangesClearCommand(scopeOf())).toBe(0);
    expect(existsSync(historyDirOf(elsewhere))).toBe(false);
    expect(existsSync(historyDirOf(memoryDir))).toBe(true);
    expect(readChanges(memoryDir)).toHaveLength(1);
  });
});
