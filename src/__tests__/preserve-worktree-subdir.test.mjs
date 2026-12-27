/* global process */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as nodeFs from 'node:fs';
import { preserveDirtyWorktree } from '../../scripts/lib/preserve-worktree.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

const base = mkdtempSync(join(tmpdir(), 'preserve-subdir-'));

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: 'pipe' });
}

let counter = 0;
function makeRepo() {
  counter += 1;
  const dir = join(base, `repo-${counter}`);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'sub', 'a.txt'), 'one\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

describe('preserveDirtyWorktree called from a subdirectory of a work tree', () => {
  it('normalizes the paths that a git clean from a subdirectory lists with .., so the manifest holds no .. segment', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'top.txt'), 'x\n');
    const result = preserveDirtyWorktree(join(repo, 'sub'), { cleanArgs: ['-fdx', '..'] });
    const manifest = JSON.parse(nodeFs.readFileSync(join(result.path, 'manifest.json'), 'utf8'));
    const paths = manifest.untracked.map((entry) => entry.path);
    expect(paths).toContain('top.txt');
    expect(paths.filter((path) => path.split('/').includes('..'))).toEqual([]);
  });

  it('snapshots the git changes of the whole work tree', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'sub', 'a.txt'), 'two\n');
    const result = preserveDirtyWorktree(join(repo, 'sub'));
    expect(result.dirty).toBe(true);
    expect(result.stashRef).toEqual(expect.any(String));
    expect(result.snapshotComplete).toBe(true);
    expect(readFileSync(join(result.path, 'diff.patch'), 'utf8')).toContain('+two');
  });

  it('copies the untracked files that a git clean from the subdirectory names, with their paths in the tree', () => {
    const repo = makeRepo();
    mkdirSync(join(repo, 'sub', 'build'), { recursive: true });
    writeFileSync(join(repo, 'sub', 'build', 'out.txt'), 'built\n');
    const result = preserveDirtyWorktree(join(repo, 'sub'), { cleanArgs: ['-fd', 'build/'] });
    const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8'));
    expect(manifest.untracked.map((entry) => entry.path)).toContain('sub/build/out.txt');
  });

  it('does not copy the untracked files outside the subdirectory that a git clean there would not remove', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'big.bin'), 'outside\n');
    const result = preserveDirtyWorktree(join(repo, 'sub'), { cleanArgs: ['-fdx'] });
    const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8'));
    expect(manifest.untracked.map((entry) => entry.path)).not.toContain('big.bin');
  });
});
