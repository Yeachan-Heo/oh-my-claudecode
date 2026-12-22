import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../local-worktree.js';
import { codeOf, git } from './local-worktree-fixtures.js';

// Kept apart from local-worktree.test.ts so that CI can run it on Windows: the rest of that file uses mkfifo and symlinks.
describe('local_worktree nested snapshots', () => {
  let repo: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-local-')));
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'owner@example.invalid']);
    git(repo, ['config', 'user.name', 'owner']);
    writeFileSync(join(repo, 'a.txt'), 'original\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(repo, 'b.txt'), 'untracked\n');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('refuses to destroy a branch that holds an inner snapshot', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const inner = createLocalWorktreeProvider(branch.location);
    const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');

    expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
  });

  it('refuses to destroy a branch whose .git was removed while it holds an inner snapshot', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    createLocalWorktreeProvider(branch.location).snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    rmSync(join(branch.location, '.git'), { force: true });

    expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
  });
});
