import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  it('snapshots the git changes of the whole work tree', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'sub', 'a.txt'), 'two\n');
    const result = preserveDirtyWorktree(join(repo, 'sub'));
    expect(result.dirty).toBe(true);
    expect(result.stashRef).toEqual(expect.any(String));
    expect(result.snapshotComplete).toBe(true);
    expect(readFileSync(join(result.path, 'diff.patch'), 'utf8')).toContain('+two');
  });
});
