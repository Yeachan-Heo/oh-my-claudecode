import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryPathFor } from '../local-worktree.js';
import { codeOf, git, initRepo } from './local-worktree-fixtures.js';

describe('local_worktree sandbox provider', () => {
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

  it('refuses to destroy another repository checkout named by a shared registry', () => {
    // A shared state directory puts both repositories' sandboxes in one directory, as a workspace setup does.
    const sharedState = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-state-')));
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = sharedState;
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-ws-')));
    try {
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      const repoA = join(workspace, 'a');
      const repoB = join(workspace, 'b');
      initRepo(repoA);
      initRepo(repoB);
      const providerB = createLocalWorktreeProvider(repoB);
      const snapshotB = providerB.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branchB = providerB.fork(snapshotB.snapshot_id);
      writeFileSync(join(branchB.location, 'uncommitted.txt'), 'keep me\n');

      // A damaged registry of A names B's checkout as its own branch.
      mkdirSync(dirname(registryPathFor(repoA)), { recursive: true });
      writeFileSync(
        registryPathFor(repoA),
        JSON.stringify({
          snapshots: {},
          branches: {
            [branchB.branch_isolation_id]: {
              provider_id: 'local_worktree',
              branch_isolation_id: branchB.branch_isolation_id,
              snapshot_id: snapshotB.snapshot_id,
              snapshot_ref: 'a'.repeat(40),
              location: branchB.location,
              egress_policy_id: null,
              achieved_fidelity: 'filesystem_only',
            },
          },
          pending_ref_removals: [],
        }),
      );

      const providerA = createLocalWorktreeProvider(repoA);
      expect(codeOf(() => providerA.destroy(branchB.branch_isolation_id))).toBe('unsafe_branch_location');
      expect(readFileSync(join(branchB.location, 'uncommitted.txt'), 'utf8')).toBe('keep me\n');
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      rmSync(workspace, { recursive: true, force: true });
      rmSync(sharedState, { recursive: true, force: true });
    }
  });
  it('forks the files a sparse checkout keeps out of the parent', () => {
    mkdirSync(join(repo, 'sub'), { recursive: true });
    mkdirSync(join(repo, 'other'), { recursive: true });
    writeFileSync(join(repo, 'sub', 'included.txt'), 'in\n');
    writeFileSync(join(repo, 'other', 'tracked.txt'), 'out\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'add dirs']);
    git(repo, ['sparse-checkout', 'init', '--cone']);
    git(repo, ['sparse-checkout', 'set', 'sub']);
    // Materialized again and edited, so the snapshot captures this content.
    mkdirSync(join(repo, 'other'), { recursive: true });
    writeFileSync(join(repo, 'other', 'tracked.txt'), 'edited\n');

    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);

    expect(readFileSync(join(branch.location, 'other', 'tracked.txt'), 'utf8')).toBe('edited\n');
  });

  const symlinkIt = process.platform === 'win32' ? it.skip : it;
  symlinkIt('snapshots with a state directory that is a symlink', () => {
    const store = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-store-')));
    symlinkSync(store, join(repo, '.omc'));
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      // The exclusion is applied at the symlink; a path below it is not a valid pathspec.
      const names = git(repo, ['ls-tree', '-r', '--name-only', snapshot.rootfs_digest]).split('\n');
      expect(names).not.toContain('.omc');
      expect(names).toContain('a.txt');
    } finally {
      rmSync(join(repo, '.omc'), { force: true });
      rmSync(store, { recursive: true, force: true });
    }
  });
  symlinkIt('removes the registration of a branch under a symlinked sandboxes directory', () => {
    const store = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-store-')));
    mkdirSync(join(repo, '.omc'), { recursive: true });
    symlinkSync(store, join(repo, '.omc', 'sandboxes'));
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      const worktrees = git(repo, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree '));
      expect(worktrees).toHaveLength(1);
      expect(existsSync(join(store, branch.branch_isolation_id))).toBe(false);
    } finally {
      rmSync(join(repo, '.omc'), { recursive: true, force: true });
      rmSync(store, { recursive: true, force: true });
    }
  });
});
