import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parsePatch } from '../parser.js';
import { planPatch, type PatchTargetResolver, type PlannedChange } from '../plan.js';

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-plan-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'app.py'), 'import os\nprint("Hi")\n');
  writeFileSync(join(dir, 'old.txt'), 'gone\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Resolves a patch path under the temporary directory, without the project checks (sub-step 4 adds those). */
const resolver: PatchTargetResolver = (file, mustExist) => {
  const path = resolve(dir, file);
  const exists = existsSync(path);
  if (mustExist && !exists) throw new Error(`no such file: ${file}`);
  return { path, exists };
};

describe('planPatch on a symbolic link', () => {
  it('refuses to delete a link, which would delete the file it points to', () => {
    const linked: PatchTargetResolver = () => ({ path: join(dir, 'old.txt'), exists: true, symlink: true });
    expect(() => planPatch(parsePatch([BEGIN, '*** Delete File: link.txt', END].join('\n')), linked)).toThrow(
      /symbolic link/,
    );
  });

  it('refuses to move a link away, which would move the file it points to', () => {
    const linked: PatchTargetResolver = (file) =>
      file === 'link.txt'
        ? { path: join(dir, 'old.txt'), exists: true, symlink: true }
        : { path: resolve(dir, file), exists: false };
    const ops = parsePatch([BEGIN, '*** Update File: link.txt', '*** Move to: moved.txt', '@@', '-gone', '+here', END].join('\n'));
    expect(() => planPatch(ops, linked)).toThrow(/symbolic link/);
  });
});

function plan(lines: string[]): PlannedChange[] {
  return planPatch(parsePatch([BEGIN, ...lines, END].join('\n')), resolver);
}

function changeOf(changes: PlannedChange[], file: string): PlannedChange | undefined {
  return changes.find((change) => change.path === resolve(dir, file));
}

describe('planPatch', () => {
  it('plans an add, an update that moves the file, and a delete as file changes', () => {
    const changes = plan([
      '*** Add File: a.txt',
      '+hello',
      '*** Update File: src/app.py',
      '*** Move to: src/main.py',
      '@@',
      '-print("Hi")',
      '+print("Hello")',
      '*** Delete File: old.txt',
    ]);
    expect(changes).toHaveLength(4);
    expect(changeOf(changes, 'a.txt')?.after).toBe('hello\n');
    expect(changeOf(changes, 'src/main.py')?.after).toBe('import os\nprint("Hello")\n');
    expect(changeOf(changes, 'src/main.py')?.before).toBeNull();
    expect(changeOf(changes, 'src/app.py')?.after).toBeNull();
    expect(changeOf(changes, 'old.txt')?.after).toBeNull();
  });

  it('refuses an Add File on a file that exists', () => {
    expect(() => plan(['*** Add File: old.txt', '+new'])).toThrow('Add File: old.txt already exists');
  });

  it('refuses a Move to onto a file that exists', () => {
    expect(() => plan(['*** Update File: src/app.py', '*** Move to: old.txt', '@@', '-import os', '+import sys'])).toThrow(
      'Move to: old.txt already exists',
    );
  });

  it('refuses a Move to that names the same file', () => {
    expect(() => plan(['*** Update File: src/app.py', '*** Move to: src/app.py', '@@', '-import os', '+import sys'])).toThrow(
      'is the same file',
    );
  });

  it('fails on a hunk that does not match, naming the file and the hunk', () => {
    expect(() => plan(['*** Update File: old.txt', '@@', '-nope', '+here'])).toThrow(
      'Failed to find context for hunk 1 in old.txt',
    );
    expect(() =>
      plan(['*** Update File: src/app.py', '@@', '-import os', '+import sys', '@@', '-missing', '+x']),
    ).toThrow('Failed to find context for hunk 2 in src/app.py');
  });

  it('plans a delete and an add of the same path as one change', () => {
    const changes = plan(['*** Delete File: old.txt', '*** Add File: old.txt', '+new']);
    expect(changes).toEqual([
      { path: resolve(dir, 'old.txt'), before: Buffer.from('gone\n'), after: 'new\n', mode: expect.any(Number), planned: expect.anything() },
    ]);
  });

  it('refuses a Delete File on a file that does not exist', () => {
    expect(() => plan(['*** Delete File: absent.txt'])).toThrow('Delete File: absent.txt does not exist');
  });

  it('updates a file added earlier in the same patch', () => {
    const changes = plan([
      '*** Add File: fresh.txt',
      '+one',
      '*** Update File: fresh.txt',
      '@@',
      '-one',
      '+two',
    ]);
    expect(changes).toHaveLength(1);
    expect(changeOf(changes, 'fresh.txt')?.before).toBeNull();
    expect(changeOf(changes, 'fresh.txt')?.after).toBe('two\n');
  });

  it('adds and then deletes a file in one patch without a net change', () => {
    expect(plan(['*** Add File: fresh.txt', '+one', '*** Delete File: fresh.txt'])).toEqual([]);
  });

  it('updates the destination of a move made earlier in the same patch', () => {
    const changes = plan([
      '*** Update File: src/app.py',
      '*** Move to: src/main.py',
      '@@',
      '-print("Hi")',
      '+print("Hello")',
      '*** Update File: src/main.py',
      '@@',
      '-import os',
      '+import sys',
    ]);
    expect(changes).toHaveLength(2);
    expect(changeOf(changes, 'src/main.py')?.before).toBeNull();
    expect(changeOf(changes, 'src/main.py')?.after).toBe('import sys\nprint("Hello")\n');
    expect(changeOf(changes, 'src/app.py')?.after).toBeNull();
  });

  it('refuses a file that is not UTF-8 text', () => {
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    expect(() => plan(['*** Update File: bin.dat', '@@', '-A', '+B'])).toThrow('bin.dat is not UTF-8 text');
  });

  it('leaves out a file whose content the hunks do not change', () => {
    expect(plan(['*** Update File: old.txt', '@@', '-gone', '+gone'])).toEqual([]);
  });

  it('keeps a file without a final line break without one', () => {
    writeFileSync(join(dir, 'nolf.txt'), 'a\nb');
    const [change] = plan(['*** Update File: nolf.txt', '@@', '-b', '+c']);
    expect(change.after).toBe('a\nc');
    expect(readFileSync(join(dir, 'nolf.txt'), 'utf8')).toBe('a\nb');
  });

  it('writes the changed line of a CRLF file with CRLF and keeps the other lines as they were', () => {
    writeFileSync(join(dir, 'win.txt'), 'a\r\nb\r\nc\r\n');
    const [change] = plan(['*** Update File: win.txt', '@@', ' a', '-b', '+B']);
    expect(change.after).toBe('a\r\nB\r\nc\r\n');
  });

  it('writes no stray carriage return when a CRLF file without a final newline gets a new last line', () => {
    writeFileSync(join(dir, 'win.txt'), 'a\r\nb');
    const [change] = plan(['*** Update File: win.txt', '@@', ' a', '-b', '+B']);
    expect(change.after).toBe('a\r\nB');
  });

  it('leaves no carriage return when a hunk removes the last line of a CRLF file without a final newline', () => {
    writeFileSync(join(dir, 'win.txt'), 'a\r\nb');
    const [change] = plan(['*** Update File: win.txt', '@@', ' a', '-b']);
    expect(change.after).toBe('a');
  });

  it('leaves no carriage return when a hunk removes the last two lines of a CRLF file without a final newline', () => {
    writeFileSync(join(dir, 'win.txt'), 'a\r\nb\r\nc');
    const [change] = plan(['*** Update File: win.txt', '@@', ' a', '-b', '-c']);
    expect(change.after).toBe('a');
  });

  it('gives the old last line of a CRLF file without a final newline its line ending when a line is appended', () => {
    writeFileSync(join(dir, 'win.txt'), 'a\r\nb');
    const [change] = plan(['*** Update File: win.txt', '@@', ' b', '+c']);
    expect(change.after).toBe('a\r\nb\r\nc');
  });
});
