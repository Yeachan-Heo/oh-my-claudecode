import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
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

describe('undo record retention', () => {
  it('keeps the 50 newest records and removes the oldest when a newer patch is saved', () => {
    // Fifty records from earlier patches, each saved a second after the one before it.
    const older = Array.from({ length: 50 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    older.forEach((id, i) => {
      mkdirSync(join(undoDir, id), { recursive: true });
      const manifest = join(undoDir, id, 'manifest.json');
      writeFileSync(manifest, JSON.stringify({ version: 1, files: [] }));
      const when = new Date(1_000_000_000_000 + i * 1000);
      utimesSync(manifest, when, when);
    });

    const { id } = applyPatch(patch(['*** Add File: fresh.txt', '+x']), { root, undoDir, resolve: resolver });

    const kept = readdirSync(undoDir);
    expect(kept).toHaveLength(50);
    expect(kept).toContain(id ?? '');
    expect(kept).not.toContain(older[0]);
    expect(kept).toContain(older[49]);
  });
});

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

  it('refuses to remove an added file edited between the preflight and the restoration', () => {
    const { id } = applyPatch(patch(['*** Add File: a.txt', '+hello']), { root, undoDir, resolve: resolver });
    let calls = 0;
    const racing: PatchTargetResolver = (file, mustExist) => {
      const target = resolver(file, mustExist);
      calls += 1;
      if (calls === 2) writeFileSync(join(root, 'a.txt'), 'edited after preflight\n');
      return target;
    };

    expect(() => undoPatch(undoDir, id as string, racing)).toThrow(/Refusing to undo patch/);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('edited after preflight\n');
    expect(existsSync(join(undoDir, id as string, 'manifest.json'))).toBe(true);
  });

  it('refuses to overwrite an updated file edited between the preflight and the restoration', () => {
    const { id } = applyPatch(
      patch(['*** Update File: src/app.py', '@@', '-print("Hi")', '+print("Hello")']),
      { root, undoDir, resolve: resolver },
    );
    let calls = 0;
    const racing: PatchTargetResolver = (file, mustExist) => {
      const target = resolver(file, mustExist);
      calls += 1;
      if (calls === 2) writeFileSync(join(root, 'src', 'app.py'), 'edited after preflight\n');
      return target;
    };

    expect(() => undoPatch(undoDir, id as string, racing)).toThrow(/Refusing to undo patch/);
    expect(readFileSync(join(root, 'src', 'app.py'), 'utf8')).toBe('edited after preflight\n');
    expect(existsSync(join(undoDir, id as string, 'manifest.json'))).toBe(true);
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

  it.skipIf(process.platform === 'win32')('refuses a FIFO target without blocking', () => {
    const { id } = applyPatch(patch(['*** Add File: a.txt', '+hello']), { root, undoDir, resolve: resolver });
    rmSync(join(root, 'a.txt'));
    expect(spawnSync('mkfifo', [join(root, 'a.txt')]).status).toBe(0);
    expect(() => undoPatch(undoDir, id as string, resolver)).toThrow(/not a regular file/);
    expect(existsSync(join(undoDir, id as string, 'manifest.json'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses a regular target replaced by a FIFO before the later re-read', () => {
    const { id } = applyPatch(patch(['*** Add File: a.txt', '+hello']), { root, undoDir, resolve: resolver });
    let calls = 0;
    const racing: PatchTargetResolver = (file, mustExist) => {
      const target = resolver(file, mustExist);
      calls += 1;
      if (calls === 2) {
        rmSync(join(root, 'a.txt'));
        expect(spawnSync('mkfifo', [join(root, 'a.txt')]).status).toBe(0);
      }
      return target;
    };
    expect(() => undoPatch(undoDir, id as string, racing)).toThrow(/not a regular file/);
    expect(existsSync(join(undoDir, id as string, 'manifest.json'))).toBe(true);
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

  // Each manifest below is valid except for the one field under test, so the 'is damaged' reason is that field's.
  const RECORD = '11111111-1111-4111-8111-111111111111';
  function writeRecord(manifest: Record<string, unknown>): void {
    mkdirSync(join(undoDir, RECORD), { recursive: true });
    writeFileSync(join(undoDir, RECORD, 'manifest.json'), JSON.stringify({ version: 1, root, ...manifest }));
  }

  it('refuses a record whose manifest names a copy outside the record', () => {
    writeRecord({ version: 1, files: [{ path: 'old.txt', copy: '../../secret', after: null }] });
    expect(() => undoPatch(undoDir, RECORD, resolver)).toThrow('is damaged');
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('gone\n');
  });

  it('refuses a copy name that only starts like a record file', () => {
    writeRecord({ version: 1, files: [{ path: 'old.txt', copy: '1.bin/../../x', after: null }] });
    expect(() => undoPatch(undoDir, RECORD, resolver)).toThrow('is damaged');
  });

  it('refuses a mode outside the permission bits', () => {
    writeRecord({ version: 1, files: [{ path: 'old.txt', copy: null, mode: 0o10000, after: null }] });
    expect(() => undoPatch(undoDir, RECORD, resolver)).toThrow('is damaged');
  });

  it('refuses an after hash that is not 64 hex characters', () => {
    writeRecord({ version: 1, files: [{ path: 'old.txt', copy: null, after: 'not-a-hash' }] });
    expect(() => undoPatch(undoDir, RECORD, resolver)).toThrow('is damaged');
  });

  it('restores a file from a valid record whose copy and hashes are well formed', () => {
    // The file is in its after state, so undo is allowed to restore it from the copy.
    const after = createHash('sha256').update(readFileSync(join(root, 'old.txt'))).digest('hex');
    mkdirSync(join(undoDir, RECORD), { recursive: true });
    writeFileSync(join(undoDir, RECORD, '0.bin'), 'before\n');
    writeRecord({ version: 1, files: [{ path: 'old.txt', copy: '0.bin', after }] });
    expect(undoPatch(undoDir, RECORD, resolver)).toEqual(['old.txt']);
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('before\n');
  });
});
