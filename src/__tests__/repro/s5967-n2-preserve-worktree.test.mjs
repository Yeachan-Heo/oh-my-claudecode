/* global process */
// Audit positions on scripts/lib/preserve-worktree.mjs: D034-N1, D04270, D034-N2, D04267 (subdirectory snapshot) and D04269 (clean -f --no-dry-run).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { preserveDirtyWorktree } from '../../../scripts/lib/preserve-worktree.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

let base;
let savedHome;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 's5967-n2-preserve-'));
  savedHome = process.env.HOME;
  process.env.HOME = base;
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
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
  it('[D034-N1, D04270, D034-N2, D04267] the snapshot is the git snapshot of the tracked change', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'sub', 'a.txt'), 'two\n');
    const result = preserveDirtyWorktree(join(repo, 'sub'));
    expect(result.dirty).toBe(true);
    expect(result.stashRef).toEqual(expect.any(String));
    expect(result.snapshotComplete).toBe(true);
    expect(readFileSync(join(result.path, 'diff.patch'), 'utf8')).toContain('+two');
  });
});

describe('preserveDirtyWorktree with a git clean command that forces removal', () => {
  it('[D04269] the safety snapshot removes no untracked file', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'untracked.txt'), 'keep\n');
    preserveDirtyWorktree(repo, { cleanArgs: ['-f', '--no-dry-run'] });
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(true);
  });
});
