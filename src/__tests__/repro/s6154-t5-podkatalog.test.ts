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

function repoWithDirtyRoot(subHasTrackedFile: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 's6154-'));
  roots.push(root);
  mkdirSync(join(root, 'sub'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(root, 'f.txt'), 'one\n');
  if (subHasTrackedFile) writeFileSync(join(root, 'sub', 'g.txt'), 'g one\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one');
  writeFileSync(join(root, 'f.txt'), 'two\n');
  return root;
}

describe('a subdirectory snapshot covers the whole work tree that holds it', () => {
  it.each([true, false])('keeps the change outside sub (sub tracked file: %s)', (subHasTrackedFile) => {
    const root = repoWithDirtyRoot(subHasTrackedFile);
    const result = preserveDirtyWorktree(join(root, 'sub'));
    expect(result.dirty).toBe(true);
    expect(result.snapshotComplete).toBe(true);
    if (result.path === null) throw new Error('a dirty worktree has no snapshot');
    // The work tree is recorded by its real path (git resolves symbolic links, so a symlinked temporary directory differs from root).
    expect(JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8')).worktree).toBe(realpathSync(root));
    expect(readFileSync(join(result.path, 'diff.patch'), 'utf8')).toContain('+two');
  });

  it('copies only the subdirectory with workTreeRoot (the tree around it is not its state)', () => {
    const root = repoWithDirtyRoot(true);
    const result = preserveDirtyWorktree(join(root, 'sub'), { workTreeRoot: true });
    if (result.path === null) throw new Error('a dirty worktree has no snapshot');
    expect(JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8')).worktree).toBe(realpathSync(join(root, 'sub')));
  });
});
