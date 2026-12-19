import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { applyPatch } from '../apply.js';
import { PatchError } from '../parser.js';
import type { PatchTargetResolver } from '../plan.js';
import { undoPatch } from '../undo.js';

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';

function patch(lines: string[]): string {
  return [BEGIN, ...lines, END].join('\n');
}

let root: string;
let undoDir: string;
let stateBase: string;

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-undo-')));
  stateBase = base;
  root = join(base, 'project');
  undoDir = join(base, 'state', 'patch-undo');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.py'), 'import os\nprint("Hi")\n');
  writeFileSync(join(root, 'old.txt'), 'gone\n');
});

afterEach(() => {
  rmSync(stateBase, { recursive: true, force: true });
});

const resolver: PatchTargetResolver = (file, mustExist) => {
  const path = resolve(root, file);
  const exists = existsSync(path);
  if (mustExist && !exists) throw new PatchError(`No such file: ${file}`);
  return { path, exists };
};

describe('undoPatch after the files were edited again', () => {
  it('refuses to restore a changed file and leaves the later edit and the record in place', () => {
    const { id } = applyPatch(
      patch(['*** Update File: src/app.py', '@@', '-print("Hi")', '+print("Hello")']),
      { root, undoDir, resolve: resolver },
    );
    writeFileSync(join(root, 'src', 'app.py'), 'edited later\n');

    expect(() => undoPatch(undoDir, id as string, resolver)).toThrow(/src\/app\.py/);
    expect(readFileSync(join(root, 'src', 'app.py'), 'utf8')).toBe('edited later\n');
    expect(existsSync(join(undoDir, id as string, 'manifest.json'))).toBe(true);
  });

  it('refuses to delete an added file that the user kept working in', () => {
    const { id } = applyPatch(patch(['*** Add File: a.txt', '+hello']), { root, undoDir, resolve: resolver });
    writeFileSync(join(root, 'a.txt'), 'hello\nmore\n');

    expect(() => undoPatch(undoDir, id as string, resolver)).toThrow(/a\.txt/);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('hello\nmore\n');
  });
});

describe('undoPatch', () => {
  it('restores the bytes of the changed files and removes the added one', () => {
    const appBefore = readFileSync(join(root, 'src', 'app.py'));
    const oldBefore = readFileSync(join(root, 'old.txt'));
    const { id } = applyPatch(
      [
        BEGIN,
        '*** Add File: a.txt',
        '+hello',
        '*** Update File: src/app.py',
        '@@',
        '-print("Hi")',
        '+print("Hello")',
        '*** Delete File: old.txt',
        END,
      ].join('\n'),
      { root, undoDir, resolve: resolver },
    );
    expect(id).not.toBeNull();
    expect(existsSync(join(root, 'a.txt'))).toBe(true);

    const restored = undoPatch(undoDir, id ?? '', resolver);

    expect(readFileSync(join(root, 'src', 'app.py')).equals(appBefore)).toBe(true);
    expect(readFileSync(join(root, 'old.txt')).equals(oldBefore)).toBe(true);
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
    expect(restored).toEqual(['old.txt', join('src', 'app.py'), 'a.txt']);
    expect(existsSync(join(undoDir, id ?? ''))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('gives a deleted file its mode back', () => {
    chmodSync(join(root, 'old.txt'), 0o750);
    const { id } = applyPatch(patch(['*** Delete File: old.txt']), { root, undoDir, resolve: resolver });
    expect(existsSync(join(root, 'old.txt'))).toBe(false);
    undoPatch(undoDir, id ?? '', resolver);
    expect(statSync(join(root, 'old.txt')).mode & 0o777).toBe(0o750);
  });

  it('refuses an id that names no record', () => {
    expect(() => undoPatch(undoDir, '00000000-0000-4000-8000-000000000000', resolver)).toThrow(
      'No patch record with id',
    );
    expect(() => undoPatch(undoDir, '../../etc', resolver)).toThrow('No patch record with id');
  });

  it('refuses a second undo of the same record', () => {
    const { id } = applyPatch(
      [BEGIN, '*** Update File: old.txt', '@@', '-gone', '+here', END].join('\n'),
      { root, undoDir, resolve: resolver },
    );
    undoPatch(undoDir, id ?? '', resolver);
    expect(() => undoPatch(undoDir, id ?? '', resolver)).toThrow('No patch record with id');
  });

  it('refuses a record whose manifest names a copy outside the record', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    mkdirSync(join(undoDir, id), { recursive: true });
    writeFileSync(
      join(undoDir, id, 'manifest.json'),
      JSON.stringify({ version: 1, files: [{ path: 'old.txt', copy: '../../secret' }] }),
    );
    expect(() => undoPatch(undoDir, id, resolver)).toThrow('is damaged');
  });
});
