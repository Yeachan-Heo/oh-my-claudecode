import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { preserveDirtyWorktree } from '../../../scripts/lib/preserve-worktree.mjs';

// `cd sub && git reset --hard` resets the whole work tree: the snapshot of sub must include the changes outside sub (f.txt here).
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 's6154-'));
  roots.push(root);
  mkdirSync(join(root, 'sub'));
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  return root;
}

function git(root: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
}

function repoWithDirtyRoot(subHasTrackedFile: boolean): string {
  const root = newRoot();
  writeFileSync(join(root, 'f.txt'), 'one\n');
  if (subHasTrackedFile) writeFileSync(join(root, 'sub', 'g.txt'), 'g one\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'one']);
  writeFileSync(join(root, 'f.txt'), 'two\n');
  return root;
}

function manifestOf(path: string): { worktree: string; snapshotComplete: boolean } {
  return JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8'));
}

describe('wholeWorktree snapshots the work tree that holds a subdirectory', () => {
  it.each([true, false])('keeps the change outside sub (sub tracked file: %s)', (subHasTrackedFile) => {
    const root = repoWithDirtyRoot(subHasTrackedFile);
    const result = preserveDirtyWorktree(join(root, 'sub'), { wholeWorktree: true });
    expect(result.dirty).toBe(true);
    expect(result.snapshotComplete).toBe(true);
    expect(manifestOf(result.path).worktree).toBe(realpathSync(root));
    expect(readFileSync(join(result.path, 'diff.patch'), 'utf8')).toContain('+two');
  });

  it('keeps the subdirectory copy without the option (clean and other plain targets)', () => {
    const root = repoWithDirtyRoot(true);
    const result = preserveDirtyWorktree(join(root, 'sub'));
    expect(manifestOf(result.path).worktree).toBe(realpathSync(join(root, 'sub')));
  });

  it('copies the ignored files that the revision of a reset tracks', () => {
    const root = newRoot();
    writeFileSync(join(root, '.gitignore'), '*.ign\n');
    writeFileSync(join(root, 'f.txt'), 'one\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'one']);
    git(root, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(root, 'sub', 'x.ign'), 'tracked\n');
    git(root, ['add', '-f', 'sub/x.ign']);
    git(root, ['commit', '-q', '-m', 'track x.ign']);
    git(root, ['checkout', '-q', '-']);
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'x.ign'), 'local\n');
    const result = preserveDirtyWorktree(join(root, 'sub'), { wholeWorktree: true, targetWords: ['other'] });
    expect(readFileSync(join(result.path, 'untracked', 'sub', 'x.ign'), 'utf8')).toBe('local\n');
  });

  it('copies the indexed files of a repository without a first commit', () => {
    const root = newRoot();
    writeFileSync(join(root, 'sub', 'c.txt'), 'c\n');
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
    const result = preserveDirtyWorktree(join(root, 'sub'), { wholeWorktree: true });
    expect(manifestOf(result.path).snapshotComplete).toBe(false);
    expect(readFileSync(join(result.path, 'untracked', 'sub', 'c.txt'), 'utf8')).toBe('c\n');
  });
});
