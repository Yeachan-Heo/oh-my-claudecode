/* global process */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { preserveDirtyWorktree } from '../../scripts/lib/preserve-worktree.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

const base = mkdtempSync(join(tmpdir(), 'preserve-clean-'));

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
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

describe('preserveDirtyWorktree with a git clean command that forces removal', () => {
  it('the safety snapshot leaves untracked files in place', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'untracked.txt'), 'keep\n');
    preserveDirtyWorktree(repo, { cleanArgs: ['-f', '--no-dry-run'] });
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(true);
  });

  it('the safety snapshot leaves untracked files in place when --no-dry abbreviates the option', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'untracked.txt'), 'keep\n');
    preserveDirtyWorktree(repo, { cleanArgs: ['-f', '--no-dry'] });
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(true);
  });
});
