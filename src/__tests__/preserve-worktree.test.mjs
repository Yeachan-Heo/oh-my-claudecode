import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync as makeDir, readdirSync as listDir } from 'node:fs';
import {
  preserveDirtyWorktree,
  preserveMaxBytesFromEnv,
  prunePreserved,
  unquoteGitPath,
} from '../../scripts/lib/preserve-worktree.mjs';

const created = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } });
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'omc-preserve-'));
  created.push(dir);
  return dir;
}

function makeRepo() {
  const dir = tempDir();
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'tracked.txt'), 'one\n');
  git(dir, ['add', 'tracked.txt']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function snapshotNames(repo) {
  const root = join(repo, '.git', 'omc-preserve');
  return existsSync(root) ? readdirSync(root).sort() : [];
}

function stampFor(ageDays) {
  return new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString().replace(/[:.]/g, '-');
}

describe('git clean arguments in the snapshot', () => {
  function nestedRepo() {
    const repo = makeRepo();
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    writeFileSync(join(repo, 'a.log'), 'log\n');
    mkdirSync(join(repo, 'dir'), { recursive: true });
    writeFileSync(join(repo, 'dir', 'b.txt'), 'b\n');
    mkdirSync(join(repo, 'sub', 'deep'), { recursive: true });
    git(join(repo, 'sub'), ['init', '-q']);
    writeFileSync(join(repo, 'sub', 'x.txt'), 'x\n');
    writeFileSync(join(repo, 'sub', 'deep', 'y.txt'), 'y\n');
    return repo;
  }

  function copiedFiles(path) {
    const out = [];
    const walk = (dir, rel) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const name = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(join(dir, entry.name), name);
        else out.push(name);
      }
    };
    if (existsSync(join(path, 'untracked'))) walk(join(path, 'untracked'), '');
    return out.sort();
  }

  it('copies a nested repository with its .git when the clean has two force options', () => {
    for (const cleanArgs of [['-ffd'], ['-fd', '--force']]) {
      const repo = nestedRepo();
      const result = preserveDirtyWorktree(repo, { cleanArgs, commonDirOf: repo });
      expect(result.snapshotComplete).toBe(true);
      expect(copiedFiles(result.path)).toEqual(
        expect.arrayContaining(['a.txt', 'dir/b.txt', 'sub/x.txt', 'sub/deep/y.txt', 'sub/.git/HEAD']),
      );
      expect(existsSync(join(repo, 'sub', 'x.txt'))).toBe(true);
    }
  });

  it('leaves a nested repository out of the snapshot with one force option', () => {
    const repo = nestedRepo();
    const result = preserveDirtyWorktree(repo, { cleanArgs: ['-fd'], commonDirOf: repo });
    expect(copiedFiles(result.path)).toEqual(expect.arrayContaining(['a.txt', 'dir/b.txt']));
    expect(copiedFiles(result.path)).not.toContain('sub/x.txt');
  });

  it('resets the force count with --no-force', () => {
    const repo = nestedRepo();
    const result = preserveDirtyWorktree(repo, { cleanArgs: ['-ffd', '--no-force'], commonDirOf: repo });
    expect(copiedFiles(result.path)).not.toContain('sub/x.txt');
  });

  it.each([
    [['--for', '-d'], ['a.txt', 'dir/b.txt'], ['sub/x.txt']],
    [['--f', '-d'], ['a.txt', 'dir/b.txt'], ['sub/x.txt']],
    [['-fd', '--exc=a.log'], ['a.txt', 'dir/b.txt'], ['a.log']],
    [['-fd', '--exc', 'a.log'], ['a.txt', 'dir/b.txt'], ['a.log']],
    [['-fd', '--e=a.log'], ['a.txt', 'dir/b.txt'], ['a.log']],
    [['-fd', '--e', 'a.log'], ['a.txt', 'dir/b.txt'], ['a.log']],
    [['-fd', '--quiet'], ['a.txt', 'a.log', 'dir/b.txt'], []],
    [['-d', '--no-quiet', '-f'], ['a.txt', 'dir/b.txt'], ['sub/x.txt']],
    [['-fd', '--end-of-options', 'sub'], [], ['a.txt']],
  ])('lists the same files as git clean -n for long options and abbreviations', (cleanArgs, present, absent) => {
    const repo = nestedRepo();
    const result = preserveDirtyWorktree(repo, { cleanArgs, commonDirOf: repo });
    expect(result.snapshotComplete).toBe(true);
    const copied = copiedFiles(result.path);
    for (const file of present) expect(copied).toContain(file);
    for (const file of absent) expect(copied).not.toContain(file);
    expect(existsSync(join(repo, 'a.txt'))).toBe(true);
  });

  it.each([
    [['-fd', '-e']],
    [['-fd', '--exclude']],
    [['-fd', '--exc']],
    [['-d', '--no']],
    [['-fd', '--e']],
    [['-d', '--bogus']],
  ])('marks the snapshot incomplete for a clean option git rejects or cannot resolve', (cleanArgs) => {
    const repo = nestedRepo();
    const result = preserveDirtyWorktree(repo, { cleanArgs, commonDirOf: repo });
    expect(result.snapshotComplete).toBe(false);
    expect(existsSync(join(repo, 'a.txt'))).toBe(true);
  });
});

describe('preserveDirtyWorktree', () => {
  it('records tracked and untracked changes without touching the work tree or the stash list', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'tracked.txt'), 'two\n');
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');
    const statusBefore = git(repo, ['status', '--porcelain']);

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo });

    expect(result.dirty).toBe(true);
    expect(result.snapshotComplete).toBe(true);
    expect(result.incompleteReasons).toEqual([]);
    expect(result.path.startsWith(join(repo, '.git', 'omc-preserve') + '/')).toBe(true);
    expect(git(repo, ['status', '--porcelain'])).toBe(statusBefore);
    expect(git(repo, ['stash', 'list'])).toBe('');
    expect(readFileSync(join(result.path, 'untracked', 'new.txt'), 'utf8')).toBe('untracked\n');
    expect(sha256(join(result.path, 'untracked', 'new.txt'))).toBe(
      sha256(join(repo, 'new.txt')),
    );

    const clone = join(tempDir(), 'clone');
    git(tempDir(), ['clone', '-q', repo, clone]);
    git(clone, ['fetch', '-q', repo, `${result.stashRef}:${result.stashRef}`]);
    git(clone, ['stash', 'apply', '-q', result.stashRef]);
    expect(readFileSync(join(clone, 'tracked.txt'), 'utf8')).toBe('two\n');
  });

  it('marks the snapshot incomplete when an untracked file exceeds the byte limit', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'big.bin'), Buffer.alloc(2000, 1));

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, maxBytes: 1000 });

    expect(result.snapshotComplete).toBe(false);
    expect(result.incompleteReasons).toContain('max-bytes');
  });

  it('writes nothing for a clean work tree', () => {
    const repo = makeRepo();

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo });

    expect(result.dirty).toBe(false);
    expect(snapshotNames(repo)).toEqual([]);
  });

  it('shares one snapshot between calls without a change and makes a second one after a change', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');

    const first = preserveDirtyWorktree(repo, { commonDirOf: repo });
    const second = preserveDirtyWorktree(repo, { commonDirOf: repo });
    expect(second.path).toBe(first.path);
    expect(snapshotNames(repo)).toHaveLength(1);

    writeFileSync(join(repo, 'new.txt'), 'changed!!\n');
    const third = preserveDirtyWorktree(repo, { commonDirOf: repo });
    expect(third.path).not.toBe(first.path);
    expect(snapshotNames(repo)).toHaveLength(2);
  });

  it('does not copy untracked files under .omc', () => {
    const repo = makeRepo();
    mkdirSync(join(repo, '.omc'));
    writeFileSync(join(repo, '.omc', 'state.json'), '{}\n');
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo });

    expect(existsSync(join(result.path, 'untracked', 'new.txt'))).toBe(true);
    expect(existsSync(join(result.path, 'untracked', '.omc'))).toBe(false);
  });

  it('copies untracked and ignored files that a clean with -fdx would remove', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');
    writeFileSync(join(repo, 'ignored.log'), 'ignored\n');

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fdx'] });

    expect(result.snapshotComplete).toBe(true);
    expect(readFileSync(join(result.path, 'untracked', 'new.txt'), 'utf8')).toBe('untracked\n');
    expect(readFileSync(join(result.path, 'untracked', 'ignored.log'), 'utf8')).toBe('ignored\n');
  });

  // Windows cannot store the quote, newline or tab in a file name.
  (process.platform === 'win32' ? it.skip : it)(
    'copies untracked files whose names git quotes in clean output, and completes the snapshot',
    () => {
      const repo = makeRepo();
      writeFileSync(join(repo, 'plain.txt'), 'keep me\n');
      const quoted = ['a"b.txt', 'nl\nname.txt', 'tab\tname.txt', 'zażółć.txt'];
      for (const name of quoted) writeFileSync(join(repo, name), `${name}\n`);

      const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fd'] });

      expect(result.dirty).toBe(true);
      expect(result.snapshotComplete).toBe(true);
      expect(readFileSync(join(result.path, 'untracked', 'plain.txt'), 'utf8')).toBe('keep me\n');
      for (const name of quoted) {
        expect(readFileSync(join(result.path, 'untracked', name), 'utf8')).toBe(`${name}\n`);
      }
    },
  );

  // Linux only: other systems refuse a file name that is not valid UTF-8.
  (process.platform === 'linux' ? it : it.skip)(
    'fails closed when a git-quoted name is not valid UTF-8, even if a file with the decoded name exists',
    () => {
      const repo = makeRepo();
      const latin1Name = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]); // caf\351.txt
      writeFileSync(Buffer.concat([Buffer.from(`${repo}/`), latin1Name]), 'latin1 name\n');
      writeFileSync(join(repo, 'caf\uFFFD.txt'), 'other file\n');

      const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fd'] });

      expect(result.dirty).toBe(true);
      expect(result.snapshotComplete).toBe(false);
      expect(result.incompleteReasons).toEqual(['failed']);
    },
  );

  it('treats a tree with only ignored files as dirty when a clean would remove them', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    writeFileSync(join(repo, 'ignored.log'), 'ignored\n');

    expect(preserveDirtyWorktree(repo, { commonDirOf: repo }).dirty).toBe(false);
    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fdx'] });
    expect(result.dirty).toBe(true);
    expect(readFileSync(join(result.path, 'untracked', 'ignored.log'), 'utf8')).toBe('ignored\n');
  });

  it('copies untracked files before ignored ones when the byte limit runs out', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'aaa/\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    mkdirSync(join(repo, 'aaa'));
    writeFileSync(join(repo, 'aaa', '1.bin'), Buffer.alloc(600, 1));
    writeFileSync(join(repo, 'zzz.txt'), Buffer.alloc(600, 2));

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fdx'], maxBytes: 1000 });

    expect(existsSync(join(result.path, 'untracked', 'zzz.txt'))).toBe(true);
    expect(existsSync(join(result.path, 'untracked', 'aaa', '1.bin'))).toBe(false);
    expect(result.snapshotComplete).toBe(false);
    expect(result.incompleteReasons).toContain('max-bytes');
    expect(result.incompleteReasons).toContain('ignored-omitted');
    const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8'));
    expect(manifest.untracked).toContainEqual(
      expect.objectContaining({ path: 'aaa/1.bin', ignored: true, copied: false, reason: 'max-bytes' }),
    );
  });

  (process.platform === 'win32' ? it.skip : it)(
    'gives snapshot directories mode 0700, copied and written files mode 0600, and keeps the owner execute bit',
    () => {
      const repo = makeRepo();
      writeFileSync(join(repo, 'tracked.txt'), 'two\n');
      mkdirSync(join(repo, 'dir'));
      writeFileSync(join(repo, 'dir', 'a.txt'), 'a\n');
      writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\n');
      chmodSync(join(repo, 'run.sh'), 0o755);

      const result = preserveDirtyWorktree(repo, { commonDirOf: repo });
      const mode = (path) => statSync(path).mode & 0o777;

      expect(mode(result.path)).toBe(0o700);
      expect(mode(join(result.path, 'untracked'))).toBe(0o700);
      expect(mode(join(result.path, 'untracked', 'dir'))).toBe(0o700);
      expect(mode(join(result.path, 'untracked', 'dir', 'a.txt'))).toBe(0o600);
      expect(mode(join(result.path, 'untracked', 'run.sh'))).toBe(0o700);
      expect(mode(join(result.path, 'diff.patch'))).toBe(0o600);
      expect(mode(join(result.path, 'manifest.json'))).toBe(0o600);
    },
  );

  it('skips an ignored node_modules inside a nested repository and reports it as skipped', () => {
    const repo = makeRepo();
    const nested = join(repo, 'sub');
    mkdirSync(nested);
    git(nested, ['init', '-q']);
    writeFileSync(join(nested, '.gitignore'), 'node_modules/\n');
    mkdirSync(join(nested, 'node_modules'));
    writeFileSync(join(nested, 'node_modules', 'n.js'), 'x\n');
    writeFileSync(join(nested, 'keep.txt'), 'kept\n');
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, skipIgnoredDirs: ['node_modules'] });

    expect(readFileSync(join(result.path, 'untracked', 'sub', 'keep.txt'), 'utf8')).toBe('kept\n');
    expect(existsSync(join(result.path, 'untracked', 'sub', 'node_modules'))).toBe(false);
    expect(result.skipped).toContain('sub/node_modules');
    expect(result.snapshotComplete).toBe(true);
  });

  it('reports an exhausted budget as an incomplete snapshot', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, budgetMs: -1 });

    expect(result.snapshotComplete).toBe(false);
    expect(result.incompleteReasons).toContain('budget');
  });

  it('marks an uncertain target incomplete, and writes nothing for a clean tree', () => {
    const repo = makeRepo();
    expect(preserveDirtyWorktree(repo, { commonDirOf: repo, targetUncertain: true })).toMatchObject({
      dirty: false,
      snapshotComplete: false,
      incompleteReasons: ['target-unknown'],
    });
    expect(snapshotNames(repo)).toEqual([]);

    writeFileSync(join(repo, 'new.txt'), 'untracked\n');
    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, targetUncertain: true });
    expect(result.snapshotComplete).toBe(false);
    expect(result.incompleteReasons).toContain('target-unknown');
  });

  it('copies a directory that is not a repository into plain/ under the repository of commonDirOf', () => {
    const repo = makeRepo();
    const plain = tempDir();
    mkdirSync(join(plain, 'sub'));
    writeFileSync(join(plain, 'sub', 'a.txt'), 'x\n');

    const result = preserveDirtyWorktree(plain, { commonDirOf: repo });

    expect(result.path.startsWith(join(repo, '.git', 'omc-preserve') + '/')).toBe(true);
    expect(readFileSync(join(result.path, 'plain', 'sub', 'a.txt'), 'utf8')).toBe('x\n');
    expect(result.snapshotComplete).toBe(true);
  });

  it('copies an orphaned worktree directory with a dangling .git file into plain/', () => {
    const repo = makeRepo();
    const orphan = join(tempDir(), 'worker');
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, '.git'), 'gitdir: /nonexistent/worktrees/worker\n');
    writeFileSync(join(orphan, 'a.txt'), 'kept\n');

    const result = preserveDirtyWorktree(orphan, { commonDirOf: repo });

    expect(readFileSync(join(result.path, 'plain', 'a.txt'), 'utf8')).toBe('kept\n');
    expect(result.snapshotComplete).toBe(true);
  });

  it('orders the files of a nested repository by its own ignore rules before the byte limit', () => {
    const repo = makeRepo();
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    git(sub, ['init', '-q']);
    writeFileSync(join(sub, '.gitignore'), '*.bin\n');
    writeFileSync(join(sub, 'a.bin'), 'a'.repeat(40));
    writeFileSync(join(sub, 'z.txt'), 'z'.repeat(30));

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, maxBytes: preserveMaxBytesFromEnv('50') });

    expect(readFileSync(join(result.path, 'untracked', 'sub', 'z.txt'), 'utf8')).toBe('z'.repeat(30));
    expect(existsSync(join(result.path, 'untracked', 'sub', 'a.bin'))).toBe(false);
    expect(result.incompleteReasons).toContain('max-bytes');
    const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8'));
    expect(manifest.untracked).toContainEqual(expect.objectContaining({ path: 'sub/a.bin', copied: false, ignored: true }));
  });

  it('keeps the history of a nested repository that exists nowhere else, readable from the copy', () => {
    const repo = makeRepo();
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    git(sub, ['init', '-q']);
    writeFileSync(join(sub, 'only.txt'), 'only here\n');
    git(sub, ['add', 'only.txt']);
    git(sub, ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'only-in-nested-repo']);
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo });

    expect(result.snapshotComplete).toBe(true);
    expect(git(join(result.path, 'untracked', 'sub'), ['log', '--format=%s'])).toContain('only-in-nested-repo');
  });

  it('copies the work-tree file first and marks the snapshot incomplete when the nested history does not fit', () => {
    const repo = makeRepo();
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    git(sub, ['init', '-q']);
    writeFileSync(join(sub, 'only.txt'), 'only here\n');
    git(sub, ['add', 'only.txt']);
    git(sub, ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'only-in-nested-repo']);
    writeFileSync(join(repo, 'z.txt'), 'z'.repeat(30));

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, maxBytes: preserveMaxBytesFromEnv('200') });

    expect(readFileSync(join(result.path, 'untracked', 'z.txt'), 'utf8')).toBe('z'.repeat(30));
    expect(result.snapshotComplete).toBe(false);
    expect(result.incompleteReasons).toContain('max-bytes');
  });

  it('treats the files of a nested repository that the outer repository ignores as ignored, after new work', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'deps/\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'ignore deps']);
    const lib = join(repo, 'deps', 'lib');
    mkdirSync(lib, { recursive: true });
    git(lib, ['init', '-q']);
    writeFileSync(join(lib, 'big.dat'), 'a'.repeat(40));
    writeFileSync(join(repo, 'z.txt'), 'z'.repeat(30));

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-ffdx'], maxBytes: preserveMaxBytesFromEnv('50') });

    expect(readFileSync(join(result.path, 'untracked', 'z.txt'), 'utf8')).toBe('z'.repeat(30));
    expect(existsSync(join(result.path, 'untracked', 'deps', 'lib', 'big.dat'))).toBe(false);
    expect(result.incompleteReasons).toEqual(expect.arrayContaining(['max-bytes', 'ignored-omitted']));
  });

  it('keeps the history of a nested repository after git gc, with its empty directories restored', () => {
    for (const gc of [false, true]) {
      const repo = makeRepo();
      const sub = join(repo, 'sub');
      mkdirSync(sub);
      git(sub, ['init', '-q']);
      writeFileSync(join(sub, 'only.txt'), 'only here\n');
      git(sub, ['add', 'only.txt']);
      git(sub, ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'only-in-nested-repo']);
      if (gc) git(sub, ['gc', '-q', '--prune=now']);
      writeFileSync(join(repo, 'new.txt'), 'untracked\n');

      const result = preserveDirtyWorktree(repo, { commonDirOf: repo });

      expect(result.snapshotComplete).toBe(true);
      expect(git(join(result.path, 'untracked', 'sub'), ['log', '--format=%s'])).toContain('only-in-nested-repo');
    }
  });

  it('copies on past a nested repository whose .git cannot be read, and marks the snapshot incomplete', () => {
    for (const cleanArgs of [undefined, ['-ffdx']]) {
      const repo = makeRepo();
      writeFileSync(join(repo, 'tracked.txt'), 'one\n');
      git(repo, ['add', 'tracked.txt']);
      git(repo, ['-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'tracked']);
      writeFileSync(join(repo, 'tracked.txt'), 'two\n');
      const dead = join(repo, 'dead');
      mkdirSync(dead);
      writeFileSync(join(dead, '.git'), 'gitdir: /nonexistent/dead\n');
      writeFileSync(join(dead, 'work.txt'), 'work\n');
      writeFileSync(join(repo, 'z.txt'), 'z\n');

      const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs });

      expect(readFileSync(join(result.path, 'untracked', 'dead', 'work.txt'), 'utf8')).toBe('work\n');
      expect(readFileSync(join(result.path, 'untracked', 'z.txt'), 'utf8')).toBe('z\n');
      expect(result.stashRef).not.toBeNull();
      expect(result.snapshotComplete).toBe(false);
      expect(result.incompleteReasons).toContain('nested-ignore-unknown');
      expect(result.incompleteReasons).not.toContain('failed');
    }
  });

  it('copies the untracked file of a directory that also holds an ignored file, with a small byte limit', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '*.bin\n');
    mkdirSync(join(repo, 'mix'));
    writeFileSync(join(repo, 'mix', 'a.bin'), 'a'.repeat(40));
    writeFileSync(join(repo, 'mix', 'z.txt'), 'z'.repeat(30));

    for (const cleanArgs of [undefined, ['-fd']]) {
      const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs, maxBytes: preserveMaxBytesFromEnv('50') });
      expect(readFileSync(join(result.path, 'untracked', 'mix', 'z.txt'), 'utf8')).toBe('z'.repeat(30));
      expect(existsSync(join(result.path, 'untracked', 'mix', 'a.bin'))).toBe(false);
    }
  });
});

describe('the snapshot of a git clean', () => {
  // The files a clean with these arguments removes, as git clean -n names them; a listed directory stands for its files.
  // The listing never carries --no-dry-run, so git clean -n only lists.
  function cleanListing(repo, args) {
    const files = [];
    for (const line of git(repo, ['clean', '-n', ...args]).split('\n')) {
      if (!line.startsWith('Would remove ')) continue;
      const path = line.slice('Would remove '.length);
      if (path.endsWith('/')) files.push(...filesUnder(repo, path.slice(0, -1)));
      else files.push(path);
    }
    return files.sort();
  }

  function filesUnder(root, rel = '') {
    const out = [];
    const walk = (name) => {
      for (const entry of listDir(join(root, name), { withFileTypes: true })) {
        const path = name === '' ? entry.name : `${name}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else out.push(path);
      }
    };
    walk(rel);
    return out;
  }

  function copiedFiles(result) {
    return filesUnder(join(result.path, 'untracked')).sort();
  }

  function makeTree() {
    const repo = makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.tmp\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    writeFileSync(join(repo, 'ignored.tmp'), 'ignored\n');
    writeFileSync(join(repo, 'victim.txt'), 'victim\n');
    writeFileSync(join(repo, 'a.log'), 'log\n');
    makeDir(join(repo, 'sub'));
    writeFileSync(join(repo, 'sub', 's.txt'), 's\n');
    return repo;
  }

  it('copies exactly the files that git clean -n lists for -fdx, ignored ones included', () => {
    const repo = makeTree();
    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fdx'] });
    expect(result.dirty).toBe(true);
    expect(result.snapshotComplete).toBe(true);
    expect(copiedFiles(result)).toEqual(cleanListing(repo, ['-fdx']));
    expect(copiedFiles(result)).toContain('ignored.tmp');
  });

  it('copies exactly the files that git clean -n lists for -fd -e *.log, leaving out the excluded log', () => {
    const repo = makeTree();
    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fd', '-e', '*.log'] });
    expect(result.snapshotComplete).toBe(true);
    expect(copiedFiles(result)).toEqual(cleanListing(repo, ['-fd', '-e', '*.log']));
    expect(copiedFiles(result)).toEqual(['sub/s.txt', 'victim.txt']);
  });

  it('copies exactly the files that git clean -n lists for -fd -- sub', () => {
    const repo = makeTree();
    const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: ['-fd', '--', 'sub'] });
    expect(result.snapshotComplete).toBe(true);
    expect(copiedFiles(result)).toEqual(cleanListing(repo, ['-fd', '--', 'sub']));
    expect(copiedFiles(result)).toEqual(['sub/s.txt']);
  });

  for (const args of [['-fd', '-e'], ['-fd', '--exclude']]) {
    it(`fails the snapshot and keeps every file for ${args.join(' ')} without a pattern`, () => {
      const repo = makeTree();
      const result = preserveDirtyWorktree(repo, { commonDirOf: repo, cleanArgs: args });
      expect(result.dirty).toBe(true);
      expect(result.snapshotComplete).toBe(false);
      expect(result.incompleteReasons).toEqual(['failed']);
      expect(result.path).toBeNull();
      expect(readFileSync(join(repo, 'victim.txt'), 'utf8')).toBe('victim\n');
    });
  }
});

describe('unquoteGitPath', () => {
  it('decodes the C-style escapes git writes into the exact bytes of the name', () => {
    expect(unquoteGitPath('plain.txt')).toBe('plain.txt');
    expect(unquoteGitPath('"a\\"b.txt"')).toBe('a"b.txt');
    expect(unquoteGitPath('"nl\\nname.txt"')).toBe('nl\nname.txt');
    expect(unquoteGitPath('"caf\\303\\251.txt"')).toBe('café.txt');
  });

  it('throws on input that git does not write, so the snapshot fails closed', () => {
    for (const text of ['"abc', '"a\\', '"a\\1"', '"a\\777"', '"ab"c', '"a\\q"', '"\\351"']) {
      expect(() => unquoteGitPath(text)).toThrow();
    }
  });
});

describe('prunePreserved', () => {
  it('removes snapshots older than the age limit with their refs and keeps newer ones', () => {
    const repo = makeRepo();
    const root = join(repo, '.git', 'omc-preserve');
    const oldName = `${stampFor(15)}-0badc0de`;
    const recentName = `${stampFor(1)}-cafef00d`;
    for (const name of [oldName, recentName]) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, 'manifest.json'), '{}\n');
      git(repo, ['update-ref', `refs/omc/preserve/${name}`, 'HEAD']);
    }

    prunePreserved(join(repo, ".git"));

    expect(existsSync(join(root, oldName))).toBe(false);
    expect(git(repo, ['for-each-ref', 'refs/omc/preserve/'])).not.toContain(oldName);
    expect(existsSync(join(root, recentName))).toBe(true);
    expect(git(repo, ['for-each-ref', 'refs/omc/preserve/'])).toContain(recentName);
  });

  it('keeps directories whose name is not a snapshot stamp', () => {
    const repo = makeRepo();
    const stray = join(repo, '.git', 'omc-preserve', 'not-a-snapshot');
    mkdirSync(stray, { recursive: true });

    prunePreserved(join(repo, ".git"));

    expect(existsSync(stray)).toBe(true);
  });

  it('prunes old snapshots when a new one is taken', () => {
    const repo = makeRepo();
    const root = join(repo, '.git', 'omc-preserve');
    const oldName = `${stampFor(20)}-0badc0de`;
    mkdirSync(join(root, oldName), { recursive: true });
    writeFileSync(join(root, oldName, 'manifest.json'), '{}\n');
    writeFileSync(join(repo, 'new.txt'), 'untracked\n');

    const result = preserveDirtyWorktree(repo, { commonDirOf: repo });

    expect(existsSync(join(root, oldName))).toBe(false);
    expect(result.snapshotComplete).toBe(true);
    expect(snapshotNames(repo)).toEqual([result.path.split('/').pop()]);
  });
});
