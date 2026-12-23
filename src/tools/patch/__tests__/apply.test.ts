import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join, resolve } from 'path';
import { applyPatch, writeChange, type ApplyPatchOptions, type PatchRestorer, type PatchWriter } from '../apply.js';
import { undoPatch } from '../undo.js';
import { writeProjectFile } from '../project-files.js';
import { PatchError } from '../parser.js';
import type { PatchTargetResolver } from '../plan.js';

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let root: string;
let undoDir: string;
let stateBase: string;

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-apply-')));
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
  if (mustExist && !exists) throw new PatchError(`no such file: ${file}`);
  return { path, exists };
};

function options(write?: PatchWriter): ApplyPatchOptions {
  return { root, undoDir, resolve: resolver, ...(write ? { write } : {}) };
}

function patch(lines: string[]): string {
  return [BEGIN, ...lines, END].join('\n');
}

describe('applyPatch on a file with a byte order mark', () => {
  it('matches the first line and keeps the mark in front of the result', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    writeFileSync(join(root, 'bom.txt'), Buffer.concat([bom, Buffer.from('alpha\nbeta\n')]));
    applyPatch(patch(['*** Update File: bom.txt', '@@', '-alpha', '+ALPHA']), options());
    expect(readFileSync(join(root, 'bom.txt'))).toEqual(Buffer.concat([bom, Buffer.from('ALPHA\nbeta\n')]));
  });
});

describe('applyPatch when a restore fails after a failed write', () => {
  it('names the stuck file and the undo id, keeps the record, and the undo puts the file back', () => {
    let writes = 0;
    const write: PatchWriter = (path, content, mode, planned) => {
      writes++;
      if (writes === 2) throw new Error('disk full');
      writeChange(path, content, mode, planned);
    };
    const restore: PatchRestorer = (path, before, mode) => {
      if (path.endsWith('a.txt')) throw new Error('file is locked');
      writeProjectFile(path, before as Buffer, mode);
    };

    const failure = (() => {
      try {
        applyPatch(
          patch(['*** Add File: a.txt', '+hello', '*** Update File: src/app.py', '@@', '-print("Hi")', '+print("Hello")']),
          { ...options(write), restore },
        );
        return null;
      } catch (error) {
        return error as PatchError;
      }
    })();
    expect(failure).toBeInstanceOf(PatchError);
    const message = (failure as PatchError).message;
    expect(message).toMatch(/Restoring a\.txt failed; undo with id /);
    expect(message).not.toMatch(/No file was changed/);
    const id = /undo with id ([0-9a-f-]{36})/.exec(message)?.[1] ?? '';
    expect(UUID.test(id)).toBe(true);
    expect(existsSync(join(undoDir, id, 'manifest.json'))).toBe(true);
    expect(existsSync(join(root, 'a.txt'))).toBe(true);

    undoPatch(undoDir, id, resolver);
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
    expect(readFileSync(join(root, 'src', 'app.py'), 'utf8')).toBe('import os\nprint("Hi")\n');
  });
});

describe('applyPatch', () => {
  it('applies add, move with an edit, and delete, and reports three operations', () => {
    const result = applyPatch(
      patch([
        '*** Add File: a.txt',
        '+hello',
        '*** Update File: src/app.py',
        '*** Move to: src/main.py',
        '@@',
        '-print("Hi")',
        '+print("Hello")',
        '*** Delete File: old.txt',
      ]),
      options(),
    );
    expect(result.operations).toBe(3);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('hello\n');
    expect(readFileSync(join(root, 'src', 'main.py'), 'utf8')).toBe('import os\nprint("Hello")\n');
    expect(existsSync(join(root, 'src', 'app.py'))).toBe(false);
    expect(existsSync(join(root, 'old.txt'))).toBe(false);
    expect(result.id).toMatch(UUID);
  });

  it('leaves every file as it was when a hunk of a later file does not match', () => {
    const before = readFileSync(join(root, 'src', 'app.py'));
    expect(() =>
      applyPatch(
        patch([
          '*** Update File: src/app.py',
          '@@',
          '-import os',
          '+import sys',
          '*** Update File: old.txt',
          '@@',
          '-nope',
          '+here',
        ]),
        options(),
      ),
    ).toThrow('Failed to find context for hunk 1 in old.txt');
    expect(readFileSync(join(root, 'src', 'app.py')).equals(before)).toBe(true);
    expect(existsSync(undoDir)).toBe(false);
  });

  it('restores an updated and a deleted file when the write of an added file fails', () => {
    const appBefore = readFileSync(join(root, 'src', 'app.py'));
    const oldBefore = readFileSync(join(root, 'old.txt'));
    const failOnNew: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'new.txt') throw new Error('disk full');
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch([
          '*** Update File: src/app.py',
          '@@',
          '-import os',
          '+import sys',
          '*** Delete File: old.txt',
          '*** Add File: new.txt',
          '+x',
        ]),
        options(failOnNew),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    expect((caught as Error).message).toContain('apply_patch failed at new.txt: disk full');
    expect((caught as Error).message).toContain('No file was changed.');
    expect(readFileSync(join(root, 'src', 'app.py')).equals(appBefore)).toBe(true);
    expect(readFileSync(join(root, 'old.txt')).equals(oldBefore)).toBe(true);
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
  });

  it('removes a file the patch added when a later write fails, through the real restore', () => {
    const appBefore = readFileSync(join(root, 'src', 'app.py'));
    const failOnApp: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'app.py') throw new Error('disk full');
      writeChange(path, content, mode, planned);
    };
    expect(() =>
      applyPatch(
        patch(['*** Add File: added.txt', '+x', '*** Update File: src/app.py', '@@', '-import os', '+import sys']),
        options(failOnApp),
      ),
    ).toThrow('No file was changed.');
    expect(existsSync(join(root, 'added.txt'))).toBe(false);
    expect(readFileSync(join(root, 'src', 'app.py')).equals(appBefore)).toBe(true);
  });

  it('refuses to write a file the user edited after the plan, keeps that edit, and restores the earlier files', () => {
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    writeFileSync(join(root, 'b.txt'), 'beta\n');
    const later = new Date(Date.now() + 60_000);
    const editBetween: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'b.txt') {
        writeFileSync(path, 'edited by the user\n');
        utimesSync(path, later, later);
      }
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Update File: b.txt', '@@', '-beta', '+BETA']),
        options(editBetween),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    expect((caught as Error).message).toMatch(/apply_patch failed at b\.txt: .*after the patch was planned/);
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('edited by the user\n');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
  });

  it('refuses to create a file that appeared after the plan, and leaves it as the user wrote it', () => {
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    const appearing: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'c.txt') writeFileSync(path, 'made by the user\n');
      writeChange(path, content, mode, planned);
    };
    expect(() =>
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Add File: c.txt', '+mine']),
        options(appearing),
      ),
    ).toThrow(/after the patch was planned/);
    expect(readFileSync(join(root, 'c.txt'), 'utf8')).toBe('made by the user\n');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
  });

  it('refuses to create a file after its planned parent is replaced by a symlink outside the project', () => {
    const outside = join(stateBase, 'outside');
    mkdirSync(outside);
    mkdirSync(join(root, 'dir'));
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    const swapParent: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'new.txt') {
        rmSync(join(root, 'dir'), { recursive: true, force: true });
        symlinkSync(outside, join(root, 'dir'));
      }
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Add File: dir/new.txt', '+escaped']),
        options(swapParent),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    expect((caught as Error).message).toMatch(/parent directory changed/);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    expect(existsSync(join(root, 'dir', 'new.txt'))).toBe(false);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
  });

  it('refuses to create a file after an ancestor above its anchor is moved outside and symlinked back', () => {
    const outside = join(stateBase, 'outside');
    mkdirSync(join(outside, 'outer'), { recursive: true });
    mkdirSync(join(root, 'outer', 'inner'), { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    const swapAncestor: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'new.txt') {
        renameSync(join(root, 'outer'), join(outside, 'outer'));
        symlinkSync(join(outside, 'outer'), join(root, 'outer'));
      }
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Add File: outer/inner/new.txt', '+escaped']),
        options(swapAncestor),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    expect((caught as Error).message).toMatch(/parent directory changed/);
    expect(existsSync(join(outside, 'outer', 'inner', 'new.txt'))).toBe(false);
    expect(existsSync(join(root, 'outer', 'inner', 'new.txt'))).toBe(false);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
  });

  it('refuses to overwrite an existing file after an ancestor above its parent is symlinked outside', () => {
    const outside = join(stateBase, 'outside');
    mkdirSync(join(outside, 'outer'), { recursive: true });
    mkdirSync(join(root, 'outer'), { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    writeFileSync(join(root, 'outer', 'target.txt'), 'old\n');
    const swapAncestor: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'target.txt') {
        renameSync(join(root, 'outer'), join(outside, 'outer'));
        symlinkSync(join(outside, 'outer'), join(root, 'outer'));
      }
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Update File: outer/target.txt', '@@', '-old', '+new']),
        options(swapAncestor),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    expect((caught as Error).message).toMatch(/parent directory changed/);
    expect(readFileSync(join(outside, 'outer', 'target.txt'), 'utf8')).toBe('old\n');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
  });

  it('refuses to delete an existing file after its parent is symlinked outside', () => {
    const outside = join(stateBase, 'outside');
    mkdirSync(join(outside, 'outer'), { recursive: true });
    mkdirSync(join(root, 'outer'), { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    writeFileSync(join(root, 'outer', 'target.txt'), 'keep\n');
    const swapAncestor: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'target.txt') {
        renameSync(join(root, 'outer'), join(outside, 'outer'));
        symlinkSync(join(outside, 'outer'), join(root, 'outer'));
      }
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Delete File: outer/target.txt']),
        options(swapAncestor),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    expect((caught as Error).message).toMatch(/parent directory changed/);
    expect(readFileSync(join(outside, 'outer', 'target.txt'), 'utf8')).toBe('keep\n');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
  });

  it('refuses to create a file after its planned parent directory is replaced with another directory', () => {
    mkdirSync(join(root, 'dir'));
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    const swapParent: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'new.txt') {
        renameSync(join(root, 'dir'), join(root, 'dir-old'));
        mkdirSync(join(root, 'dir'));
      }
      writeChange(path, content, mode, planned);
    };
    expect(() =>
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Add File: dir/new.txt', '+new']),
        options(swapParent),
      ),
    ).toThrow(/parent directory changed/);
    expect(existsSync(join(root, 'dir', 'new.txt'))).toBe(false);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
  });

  it('preserves an edit made to an already-written file when a later write fails and keeps the record', () => {
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    writeFileSync(join(root, 'b.txt'), 'beta\n');
    let writes = 0;
    const editThenFail: PatchWriter = (path, content, mode, planned) => {
      writes++;
      if (writes === 2) {
        writeFileSync(join(root, 'a.txt'), 'edited during apply\n');
        throw new Error('disk full');
      }
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Update File: b.txt', '@@', '-beta', '+BETA']),
        options(editThenFail),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    const message = (caught as PatchError).message;
    expect(message).toMatch(/Restoring a\.txt failed; undo with id /);
    const id = /undo with id ([0-9a-f-]{36})/.exec(message)?.[1] ?? '';
    expect(existsSync(join(undoDir, id, 'manifest.json'))).toBe(true);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('edited during apply\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('beta\n');
  });

  it.skipIf(process.platform === 'win32')('keeps the recovery record instead of blocking when rollback finds a FIFO', () => {
    writeFileSync(join(root, 'a.txt'), 'alpha\n');
    let writes = 0;
    let mkfifoStatus: number | null = null;
    const replaceWithFifo: PatchWriter = (path, content, mode, planned) => {
      writes++;
      if (writes === 2) {
        rmSync(join(root, 'a.txt'));
        mkfifoStatus = spawnSync('mkfifo', [join(root, 'a.txt')]).status;
        throw new Error('disk full');
      }
      writeChange(path, content, mode, planned);
    };
    const started = Date.now();
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: a.txt', '@@', '-alpha', '+ALPHA', '*** Add File: b.txt', '+beta']),
        options(replaceWithFifo),
      );
    } catch (error) {
      caught = error;
    }
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(mkfifoStatus).toBe(0);
    expect(lstatSync(join(root, 'a.txt')).isFIFO()).toBe(true);
    expect(caught).toBeInstanceOf(PatchError);
    const message = (caught as Error).message;
    expect(message).toMatch(/Restoring a\.txt failed; undo with id /);
    const id = /undo with id ([0-9a-f-]{36})/.exec(message)?.[1] ?? '';
    expect(UUID.test(id)).toBe(true);
    expect(existsSync(join(undoDir, id, 'manifest.json'))).toBe(true);
    expect(existsSync(join(root, 'b.txt'))).toBe(false);
  });

  it('keeps the recovery record when rollback target ancestry was symlinked outside', () => {
    const outside = join(stateBase, 'outside');
    mkdirSync(join(outside, 'outer'), { recursive: true });
    writeFileSync(join(outside, 'outer', 'target.txt'), 'new\n');
    mkdirSync(join(root, 'outer'), { recursive: true });
    writeFileSync(join(root, 'outer', 'target.txt'), 'old\n');
    let writes = 0;
    const swapDuringApply: PatchWriter = (path, content, mode, planned) => {
      writes++;
      if (writes === 2) {
        renameSync(join(root, 'outer'), join(stateBase, 'renamed-outer'));
        symlinkSync(join(outside, 'outer'), join(root, 'outer'));
        throw new Error('disk full');
      }
      writeChange(path, content, mode, planned);
    };
    let caught: unknown;
    try {
      applyPatch(
        patch(['*** Update File: outer/target.txt', '@@', '-old', '+new', '*** Add File: b.txt', '+beta']),
        options(swapDuringApply),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchError);
    const message = (caught as Error).message;
    expect(message).toMatch(/Restoring outer\/target\.txt failed; undo with id /);
    const id = /undo with id ([0-9a-f-]{36})/.exec(message)?.[1] ?? '';
    expect(UUID.test(id)).toBe(true);
    expect(existsSync(join(undoDir, id, 'manifest.json'))).toBe(true);
    expect(readFileSync(join(outside, 'outer', 'target.txt'), 'utf8')).toBe('new\n');
    expect(readFileSync(join(stateBase, 'renamed-outer', 'target.txt'), 'utf8')).toBe('new\n');
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO target without blocking', () => {
    const fifo = join(root, 'pipe.txt');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    expect(() => applyPatch(patch(['*** Delete File: pipe.txt']), options())).toThrow(/not a regular file/);
  });

  it('removes the undo record of a patch that was rolled back', () => {
    const failOnNew: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'new.txt') throw new Error('disk full');
      writeChange(path, content, mode, planned);
    };
    expect(() =>
      applyPatch(patch(['*** Delete File: old.txt', '*** Add File: new.txt', '+x']), options(failOnNew)),
    ).toThrow(PatchError);
    expect(readdirSync(undoDir)).toHaveLength(0);
  });

  it('does nothing and returns no id when the patch changes no content', () => {
    const result = applyPatch(patch(['*** Update File: old.txt', '@@', '-gone', '+gone']), options());
    expect(result.id).toBeNull();
    expect(result.changes).toEqual([]);
    expect(existsSync(undoDir)).toBe(false);
  });

  it('stores the original bytes and mode of each changed file in its undo record', () => {
    const mode = statSync(join(root, 'src', 'app.py')).mode & 0o777;
    const result = applyPatch(patch(['*** Update File: src/app.py', '@@', '-import os', '+import sys']), options());
    const recordDir = join(undoDir, result.id ?? '');
    const manifest = JSON.parse(readFileSync(join(recordDir, 'manifest.json'), 'utf8')) as {
      files: Array<{ path: string; copy: string | null; mode?: number; after: string | null }>;
    };
    expect(manifest.files).toEqual([
      { path: join('src', 'app.py'), copy: '0.bin', mode, after: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    expect(readFileSync(join(recordDir, '0.bin'), 'utf8')).toBe('import os\nprint("Hi")\n');
  });

  it.skipIf(process.platform === 'win32')('keeps the mode of an updated file', () => {
    chmodSync(join(root, 'old.txt'), 0o755);
    applyPatch(patch(['*** Update File: old.txt', '@@', '-gone', '+here']), options());
    expect(statSync(join(root, 'old.txt')).mode & 0o777).toBe(0o755);
  });

  it.skipIf(process.platform === 'win32')('gives an added file the default mode for new files, not 0600', () => {
    applyPatch(patch(['*** Add File: a.txt', '+hello']), options());
    expect(statSync(join(root, 'a.txt')).mode & 0o777).toBe(0o666 & ~process.umask());
  });

  it.skipIf(process.platform === 'win32')('keeps the mode of a file that a move renames', () => {
    chmodSync(join(root, 'src', 'app.py'), 0o755);
    applyPatch(patch(['*** Update File: src/app.py', '*** Move to: src/main.py', '@@', '-import os', '+import sys']), options());
    expect(statSync(join(root, 'src', 'main.py')).mode & 0o777).toBe(0o755);
  });

  it('applies later update and delete operations to paths created earlier in the same patch', () => {
    const result = applyPatch(
      patch([
        '*** Add File: fresh.txt',
        '+one',
        '*** Update File: fresh.txt',
        '@@',
        '-one',
        '+two',
        '*** Add File: temp.txt',
        '+x',
        '*** Delete File: temp.txt',
      ]),
      options(),
    );
    expect(result.operations).toBe(4);
    expect(result.changes).toHaveLength(1);
    expect(readFileSync(join(root, 'fresh.txt'), 'utf8')).toBe('two\n');
    expect(existsSync(join(root, 'temp.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('uses the source mode when moving onto a deleted target and restores both modes on undo', () => {
    chmodSync(join(root, 'src', 'app.py'), 0o755);
    chmodSync(join(root, 'old.txt'), 0o644);
    const result = applyPatch(
      patch([
        '*** Delete File: old.txt',
        '*** Update File: src/app.py',
        '*** Move to: old.txt',
        '@@',
        '-import os',
        '+import sys',
      ]),
      options(),
    );
    expect(statSync(join(root, 'old.txt')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('import sys\nprint("Hi")\n');
    expect(existsSync(join(root, 'src', 'app.py'))).toBe(false);

    undoPatch(undoDir, result.id ?? '', resolver);
    expect(statSync(join(root, 'old.txt')).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('gone\n');
    expect(statSync(join(root, 'src', 'app.py')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(root, 'src', 'app.py'), 'utf8')).toBe('import os\nprint("Hi")\n');
  });

  it.skipIf(process.platform === 'win32')('restores the deleted target mode when a later write fails after a move', () => {
    chmodSync(join(root, 'src', 'app.py'), 0o755);
    chmodSync(join(root, 'old.txt'), 0o644);
    const failOnNew: PatchWriter = (path, content, mode, planned) => {
      if (basename(path) === 'new.txt') throw new Error('disk full');
      writeChange(path, content, mode, planned);
    };
    expect(() =>
      applyPatch(
        patch([
          '*** Delete File: old.txt',
          '*** Update File: src/app.py',
          '*** Move to: old.txt',
          '@@',
          '-import os',
          '+import sys',
          '*** Add File: new.txt',
          '+x',
        ]),
        options(failOnNew),
      ),
    ).toThrow(PatchError);
    expect(statSync(join(root, 'old.txt')).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('gone\n');
    expect(statSync(join(root, 'src', 'app.py')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(root, 'src', 'app.py'), 'utf8')).toBe('import os\nprint("Hi")\n');
  });
});
