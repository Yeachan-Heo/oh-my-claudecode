import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryPathFor } from '../local-worktree.js';
import { SandboxError } from '../spi.js';
import {
  codeOf,
  git,
  initRepo,
  withFixedCommitClock,
  withLocalSubmodule,
  withNestedUnpushedSubmodule,
} from './local-worktree-fixtures.js';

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

  it('snapshots the tracked and untracked files with a tree digest and byte size', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    expect(snapshot.snapshot_id).toMatch(/^[0-9a-f]{12}$/);
    expect(snapshot.fidelity_tier).toBe('filesystem_only');
    expect(snapshot.rootfs_digest).toMatch(/^[0-9a-f]{40}$/);
    expect(snapshot.byte_size).toBe('original\n'.length + 'untracked\n'.length);
  });
  it('forks a detached worktree with the snapshot files and leaves the parent unchanged', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    writeFileSync(join(repo, 'a.txt'), 'changed\n');

    const branch = provider.fork(snapshot.snapshot_id);

    expect(readFileSync(join(branch.location, 'a.txt'), 'utf8')).toBe('original\n');
    expect(readFileSync(join(branch.location, 'b.txt'), 'utf8')).toBe('untracked\n');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('changed\n');
    expect(branch.achieved_fidelity).toBe('filesystem_only');
    expect(branch.egress_policy_id).toBeNull();
    expect(branch.snapshot_id).toBe(snapshot.snapshot_id);
  });
  it('rejects a fork of an unknown snapshot', () => {
    const provider = createLocalWorktreeProvider(repo);
    expect(codeOf(() => provider.fork('ffffffffffff'))).toBe('snapshot_not_found');
  });
  it('removes the worktree on destroy, and a second destroy is a no-op', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);

    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);

    expect(existsSync(branch.location)).toBe(false);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(branch.location);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(false);
  });
  it('destroys a branch whose worktree was deleted by hand', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    rmSync(branch.location, { recursive: true, force: true });

    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);

    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(branch.location);
    expect(provider.list().branches).toEqual([]);
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
  });
  it('refuses to destroy a branch whose registry location is outside the sandboxes directory', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const outside = join(mkdtempSync(join(tmpdir(), 'omc-sandbox-outside-')), 'checkout');
    git(repo, ['worktree', 'add', '--detach', outside, 'HEAD']);
    const registryPath = registryPathFor(repo);
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, { location: string }> };
    registry.branches[branch.branch_isolation_id]!.location = outside;
    writeFileSync(registryPath, JSON.stringify(registry));

    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
      expect(existsSync(join(outside, 'a.txt'))).toBe(true);
    } finally {
      rmSync(join(outside, '..'), { recursive: true, force: true });
    }
  });
  it('keeps the snapshot while another holder remains, and drops it when the last holder is released', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const first = provider.fork(snapshot.snapshot_id);
    const second = provider.fork(snapshot.snapshot_id);

    provider.destroy(first.branch_isolation_id);
    const third = provider.fork(snapshot.snapshot_id);
    provider.destroy(third.branch_isolation_id);

    provider.release(snapshot.snapshot_id);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).not.toBe('');

    provider.destroy(second.branch_isolation_id);
    provider.release(snapshot.snapshot_id);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).toBe('');
    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('snapshot_not_found');
    expect(() => provider.release(snapshot.snapshot_id)).not.toThrow();
  });
  it('keeps a snapshot another linked worktree holds when one worktree releases its own', () => {
    // Linked worktrees share the object database: the same tree at the same timestamp is the same shadow commit in
    // both, so one worktree's release must not delete the commit the other still holds.
    const linked = join(mkdtempSync(join(tmpdir(), 'omc-sandbox-linked-')), 'checkout');
    git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
    // The same untracked file in both, so both worktrees hold the same tree.
    writeFileSync(join(linked, 'b.txt'), 'untracked\n');
    try {
      withFixedCommitClock(() => {
        const providerA = createLocalWorktreeProvider(repo);
        const providerB = createLocalWorktreeProvider(linked);
        const snapshotA = providerA.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        const snapshotB = providerB.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        expect(snapshotB.snapshot_id).toBe(snapshotA.snapshot_id);

        providerA.release(snapshotA.snapshot_id);
        // The commit survives only through the other worktree's own retention ref.
        git(repo, ['prune', '--expire=now']);
        const branch = providerB.fork(snapshotB.snapshot_id);

        expect(readFileSync(join(branch.location, 'a.txt'), 'utf8')).toBe('original\n');
        providerB.release(snapshotB.snapshot_id);
        providerB.destroy(branch.branch_isolation_id);
      });
    } finally {
      rmSync(dirname(linked), { recursive: true, force: true });
    }
  });
  it('removes the worktree when git worktree add fails after creating it', () => {
    // A failing post-checkout hook leaves the worktree registered and populated while `git worktree add` exits nonzero.
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    chmodSync(hook, 0o755);

    try {
      expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('git_failed');
    } finally {
      rmSync(hook, { force: true });
    }

    const worktrees = git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    expect(worktrees).toHaveLength(1);
    expect(provider.list().branches).toEqual([]);
  });
  it('keeps a branch holder when the same unchanged tree is snapshotted again', () => {
    // .omc is ignored here so the fork leaves the tree as it was: the same tree and clock give the same snapshot.
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.omc/\n');
    withFixedCommitClock(() => {
      const provider = createLocalWorktreeProvider(repo);
      const first = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(first.snapshot_id);

      const again = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(again.snapshot_id).toBe(first.snapshot_id);

      provider.release(first.snapshot_id);
      expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([first.snapshot_id]);
      expect(provider.fork(first.snapshot_id).snapshot_id).toBe(first.snapshot_id);
      provider.destroy(branch.branch_isolation_id);
    });
  });
  it('leaves the sandbox files out of later snapshots when .omc is not ignored', () => {
    const provider = createLocalWorktreeProvider(repo);
    const first = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    provider.fork(first.snapshot_id);

    const second = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const paths = git(repo, ['ls-tree', '-r', '--name-only', second.rootfs_digest]).split('\n');
    expect(paths.sort()).toEqual(['a.txt', 'b.txt']);
    expect(second.byte_size).toBe('original\n'.length + 'untracked\n'.length);
  });
  it('removes the new worktree when the registry cannot be saved after fork', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    // A directory where the temporary registry file goes makes the save fail after git has added the worktree.
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(blocker);
    try {
      expect(() => provider.fork(snapshot.snapshot_id)).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    expect(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
    expect(provider.list().branches).toEqual([]);
  });
  it('bounds a stalled git command and removes the checkout when a checkout hook never returns', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    // A hook that never returns must not hold the git call (and the process) forever.
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nsleep 10\n');
    chmodSync(hook, 0o755);
    const saved = process.env.OMC_SANDBOX_GIT_TIMEOUT_MS;
    process.env.OMC_SANDBOX_GIT_TIMEOUT_MS = '2000';
    try {
      let error: unknown;
      try {
        provider.fork(snapshot.snapshot_id);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(SandboxError);
      expect((error as SandboxError).code).toBe('git_failed');
      expect((error as SandboxError).message).toContain('timed out after 2000 ms');
    } finally {
      if (saved === undefined) delete process.env.OMC_SANDBOX_GIT_TIMEOUT_MS;
      else process.env.OMC_SANDBOX_GIT_TIMEOUT_MS = saved;
      rmSync(hook, { force: true });
    }

    expect(provider.list().branches).toEqual([]);
    expect(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
  });
  it('cleans a nested branch after an outer destroy across state-root settings', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-cross-root-branch-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      process.env.OMC_STATE_DIR = stateParent;
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const nestedBranch = nestedProvider.fork(nestedSnapshot.snapshot_id);
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;

      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      expect(nestedProvider.destroy(nestedBranch.branch_isolation_id)).toBe(true);
      expect(existsSync(nestedBranch.location)).toBe(false);
      expect(git(repo, ['worktree', 'list', '--porcelain', '-z'])).not.toContain(nestedBranch.location);
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
      expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).toBe('');
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('releases a cross-root nested snapshot when the process cwd was inside the removed checkout', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-cross-root-cwd-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    const originalCwd = process.cwd();
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      process.env.OMC_STATE_DIR = stateParent;
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;

      process.chdir(outer.location);
      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
      process.chdir(originalCwd);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
      expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).toBe('');
    } finally {
      try {
        process.chdir(originalCwd);
      } catch {
        // Already restored.
      }
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it('refuses to destroy a branch whose location is a link to another checkout', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    // The registry names a location under the sandboxes directory, but a link there points at another checkout.
    const target = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-target-')));
    git(repo, ['worktree', 'add', '--detach', target, 'HEAD']);
    rmSync(branch.location, { recursive: true, force: true });
    symlinkSync(target, branch.location, process.platform === 'win32' ? 'junction' : 'dir');

    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
      expect(readFileSync(join(target, 'a.txt'), 'utf8')).toBe('original\n');
      expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([branch.branch_isolation_id]);
    } finally {
      rmSync(branch.location, { force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });
  it('refuses a registry file that is not valid JSON or has the wrong shape', () => {
    const provider = createLocalWorktreeProvider(repo);
    provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const registryPath = registryPathFor(repo);

    writeFileSync(registryPath, '{"snapshots":');
    expect(codeOf(() => provider.list())).toBe('registry_invalid');

    writeFileSync(registryPath, JSON.stringify({ snapshots: {}, branches: [] }));
    expect(codeOf(() => provider.list())).toBe('registry_invalid');

    writeFileSync(registryPath, JSON.stringify({ snapshots: { abc: { holders: 'parent' } }, branches: {} }));
    expect(codeOf(() => provider.list())).toBe('registry_invalid');

    // A descriptor without its id would make a lookup throw a raw TypeError; a record keyed by another native ref and
    // an unknown tier are just as damaged.
    const snapshotRecord = (descriptor: Record<string, unknown>, nativeRef = 'a'.repeat(40)) => ({
      provider_id: 'local_worktree',
      native_ref: nativeRef,
      descriptor,
      holders: ['parent'],
    });
    const descriptor = {
      snapshot_id: 'a'.repeat(12),
      parent_sandbox_id: 'worktree',
      fidelity_tier: 'filesystem_only',
      rootfs_digest: '0'.repeat(40),
      byte_size: 1,
    };
    const { snapshot_id: _unused, ...partialDescriptor } = descriptor;

    writeFileSync(registryPath, JSON.stringify({ snapshots: { ['a'.repeat(40)]: snapshotRecord(partialDescriptor) }, branches: {} }));
    expect(codeOf(() => provider.list())).toBe('registry_invalid');
    // The lookup that used to throw a raw TypeError on the missing snapshot_id.
    expect(codeOf(() => provider.fork('ffffff'))).toBe('registry_invalid');

    writeFileSync(registryPath, JSON.stringify({ snapshots: { ['a'.repeat(40)]: snapshotRecord(descriptor, 'b'.repeat(40)) }, branches: {} }));
    expect(codeOf(() => provider.list())).toBe('registry_invalid');

    writeFileSync(registryPath, JSON.stringify({ snapshots: { ['a'.repeat(40)]: snapshotRecord({ ...descriptor, fidelity_tier: 'memory' }) }, branches: {} }));
    expect(codeOf(() => provider.list())).toBe('registry_invalid');

    // A provider this build does not have is invalid, not a record that disappears from list() and stays forkable.
    writeFileSync(
      registryPath,
      JSON.stringify({ snapshots: { ['a'.repeat(40)]: { ...snapshotRecord(descriptor), provider_id: 'unsupported-provider' } }, branches: {} }),
    );
    expect(codeOf(() => provider.list())).toBe('registry_invalid');
    expect(codeOf(() => provider.fork('ffffff'))).toBe('registry_invalid');

    // A queued removal may name only a commit id; the ref namespace is the provider's to build.
    writeFileSync(registryPath, JSON.stringify({ snapshots: {}, branches: {}, pending_ref_removals: ['refs/heads/main'] }));
    expect(codeOf(() => provider.list())).toBe('registry_invalid');
  });

  it('bounds git and removes a worktree whose checkout hook stalls', () => {
    const hooks = join(repo, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const provider = createLocalWorktreeProvider(repo, { gitTimeoutMs: 1500 });
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const started = Date.now();
    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('git_failed');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
    expect(provider.list().branches).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO registry without waiting for a writer', () => {
    const provider = createLocalWorktreeProvider(repo);
    const registryPath = registryPathFor(repo);
    mkdirSync(dirname(registryPath), { recursive: true });
    rmSync(registryPath, { force: true });
    execFileSync('mkfifo', [registryPath]);
    expect(codeOf(() => provider.list())).toBe('registry_invalid');
  });

  it('reports git_failed outside a git repository', () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-nongit-')));
    try {
      expect(codeOf(() => createLocalWorktreeProvider(outside))).toBe('git_failed');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
  it('keeps the registries of sub-repositories that share a workspace .omc apart', () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-ws-')));
    try {
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      const repoA = join(workspace, 'a');
      const repoB = join(workspace, 'b');
      initRepo(repoA);
      initRepo(repoB);
      const providerA = createLocalWorktreeProvider(repoA);
      const providerB = createLocalWorktreeProvider(repoB);
      const snapshot = providerA.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = providerA.fork(snapshot.snapshot_id);

      expect(providerB.list()).toEqual({ snapshots: [], branches: [] });
      expect(codeOf(() => providerB.fork(snapshot.snapshot_id))).toBe('snapshot_not_found');
      expect(providerB.destroy(branch.branch_isolation_id)).toBe(false);
      expect(existsSync(join(branch.location, 'a.txt'))).toBe(true);
      expect(providerA.list().branches.map((item) => item.branch_isolation_id)).toEqual([branch.branch_isolation_id]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('leaves another missing checkout registered when a hand-deleted branch is destroyed', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    // An unrelated checkout whose directory is temporarily unavailable keeps its registration.
    const other = join(realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-other-'))), 'checkout');
    git(repo, ['worktree', 'add', '--detach', other, 'HEAD']);
    rmSync(other, { recursive: true, force: true });
    rmSync(branch.location, { recursive: true, force: true });

    try {
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      const listing = git(repo, ['worktree', 'list', '--porcelain']).replace(/\\/g, '/');
      expect(listing).toContain(other.replace(/\\/g, '/'));
    } finally {
      rmSync(dirname(other), { recursive: true, force: true });
    }
  });
  it('removes the retention ref a failed snapshot registration published', () => {
    const provider = createLocalWorktreeProvider(repo);
    // A directory where the temporary registry file goes makes the registration fail after the ref is published.
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(dirname(blocker), { recursive: true });
    mkdirSync(blocker);

    try {
      expect(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' })).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).toBe('');
    expect(provider.list().snapshots).toEqual([]);
  });
  it('retries a retention ref deletion that a stale ref lock blocked', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const [ref] = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/sandboxes/']).split('\n');
    const lockPath = resolve(repo, git(repo, ['rev-parse', '--git-path', `${ref}.lock`]));
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, '');

    try {
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
      // The record is gone but the ref is not: the deletion stays queued for the next command.
      expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).not.toBe('');
      rmSync(lockPath, { force: true });
      expect(provider.release(snapshot.snapshot_id)).toBe(false);
      expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).toBe('');
    } finally {
      rmSync(lockPath, { force: true });
    }
  });
  it('cancels a queued deletion when the same snapshot is taken again', () => {
    // .omc is ignored here so the tree stays the same across both snapshots.
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.omc/\n');
    withFixedCommitClock(() => {
      const provider = createLocalWorktreeProvider(repo);
      const first = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const [ref] = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/sandboxes/']).split('\n');
      const lockPath = resolve(repo, git(repo, ['rev-parse', '--git-path', `${ref}.lock`]));
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, '');

      try {
        provider.release(first.snapshot_id);
        rmSync(lockPath, { force: true });
        const again = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        expect(again.snapshot_id).toBe(first.snapshot_id);

        // The snapshot is held again, so an unrelated command must not delete its ref through the old queue.
        expect(provider.release('ffffff')).toBe(false);
        expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).not.toBe('');
        expect(provider.fork(again.snapshot_id).snapshot_id).toBe(again.snapshot_id);
      } finally {
        rmSync(lockPath, { force: true });
      }
    });
  });
  it('snapshots while a sandbox checkout is on an orphan branch', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    // The checkout has no commit, so a staging pass that visited it would fail the next snapshot.
    git(branch.location, ['switch', '--orphan', 'orphan-branch']);

    expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);
  });

  it('refuses to destroy a branch that contains a live worktree', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const child = join(branch.location, 'child');
    git(repo, ['worktree', 'add', '--detach', child, 'HEAD']);

    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_descendants');
      expect(existsSync(join(child, 'a.txt'))).toBe(true);
    } finally {
      git(repo, ['worktree', 'remove', '--force', child]);
    }

    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses to destroy a branch with a descendant under a symlinked state directory', () => {
    const physical = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-state-')));
    rmSync(join(repo, '.omc'), { recursive: true, force: true });
    symlinkSync(physical, join(repo, '.omc'), 'dir');
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      const child = join(physical, 'sandboxes', branch.branch_isolation_id, 'child');
      git(repo, ['worktree', 'add', '--detach', child, 'HEAD']);

      try {
        // Git lists the physical child path while the branch location keeps the symlink path.
        expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_descendants');
        expect(existsSync(join(child, 'a.txt'))).toBe(true);
      } finally {
        git(repo, ['worktree', 'remove', '--force', child]);
      }

      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    } finally {
      rmSync(physical, { recursive: true, force: true });
    }
  });

  it('destroys a branch whose submodule was deinitialized after the snapshot', () => {
    withLocalSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      git(branch.location, ['submodule', 'deinit', '-q', '-f', '--', 'modsub']);

      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      expect(existsSync(branch.location)).toBe(false);
    });
  });

  it('destroys a branch whose .git was removed by an interrupted removal, and drops its worktree registration', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    rmSync(join(branch.location, '.git'), { force: true });

    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    expect(existsSync(branch.location)).toBe(false);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(`worktree ${branch.location}`);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(false);
  });

  it.each(['emb', 'lib (x86)'])('refuses to destroy a branch that holds a snapshot in %s, a gitlink with no .gitmodules', (path) => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const nested = join(branch.location, path);
    mkdirSync(nested);
    git(nested, ['init', '-q']);
    git(nested, ['config', 'user.email', 'owner@example.invalid']);
    git(nested, ['config', 'user.name', 'owner']);
    writeFileSync(join(nested, 'n.txt'), 'nested\n');
    git(nested, ['add', 'n.txt']);
    git(nested, ['commit', '-q', '-m', 'init']);
    // Only the branch's index names the repository: there is no .gitmodules declaring it.
    git(branch.location, ['update-index', '--add', '--cacheinfo', `160000,${git(nested, ['rev-parse', 'HEAD'])},${path}`]);
    const inner = createLocalWorktreeProvider(nested);
    const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');

    expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
  });

  it('refuses to destroy a branch whose nested submodule holds a snapshot', () => {
    withNestedUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      const inner = createLocalWorktreeProvider(join(branch.location, 'modsub', 'nested'));
      const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');

      expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    });
  });

  it('keys the registry of a branch the way the provider inside it does', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const inner = createLocalWorktreeProvider(branch.location);
    const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    // The inner provider keys its registry by the toplevel git reports; destroy must look at the same file.
    const toplevel = git(branch.location, ['rev-parse', '--show-toplevel']);
    expect(existsSync(registryPathFor(toplevel))).toBe(true);

    expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');

    expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || !existsSync('/usr/bin/mkfifo'))(
    'refuses a branch whose registry is a FIFO without waiting on it',
    () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      const fifo = registryPathFor(realpathSync(branch.location));
      mkdirSync(dirname(fifo), { recursive: true });
      execFileSync('mkfifo', [fifo]);

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
    },
  );

  it('does not count a removed worktree that git still lists as prunable as a live descendant', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const child = join(branch.location, 'child');
    git(repo, ['worktree', 'add', '--detach', child, 'HEAD']);
    rmSync(child, { recursive: true, force: true });

    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
  });

  it('finds a snapshot that the branch takes under OMC_STATE_DIR', () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-central-')));
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      // A provider inside the branch keeps its registry where OMC_STATE_DIR puts it, not under the branch's .omc.
      const inner = createLocalWorktreeProvider(branch.location);
      const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(existsSync(registryPathFor(realpathSync(branch.location)))).toBe(true);

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
      expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('forwards the configured git timeout to checkpoint creation', async () => {
    const startedMarker = join(repo, 'filter-started');
    const finishedMarker = join(repo, 'filter-finished');
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=slow\n');
    git(repo, ['add', '.gitattributes']);
    git(repo, ['commit', '-q', '-m', 'slow filter']);
    // Configure the filter only after the setup commit so no earlier git command can start it.
    git(repo, [
      'config',
      'filter.slow.clean',
      `echo started > "${startedMarker}"; sleep 3; echo finished > "${finishedMarker}"; cat`,
    ]);
    const provider = createLocalWorktreeProvider(repo, { gitTimeoutMs: 500 });

    const started = Date.now();
    expect(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' })).toThrow();
    // The checkpoint's git add must be bounded by the provider's timeout, not its 60 s default.
    expect(Date.now() - started).toBeLessThan(2500);
    expect(existsSync(startedMarker)).toBe(true);
    // And the filter must be killed with git's process group instead of finishing on its own.
    if (process.platform !== 'win32' && existsSync('/usr/bin/setsid')) {
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(existsSync(finishedMarker)).toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32')('bounds a git call that a blocking checkout hook holds', async () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const heartbeat = join(repo, 'hook.heartbeat');
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-checkout'),
      `#!/bin/sh\nwhile :; do echo tick >> "${heartbeat}"; sleep 0.1; done\n`,
      { mode: 0o755 },
    );
    const bounded = createLocalWorktreeProvider(repo, { gitTimeoutMs: 1000 });

    let message = '';
    try {
      bounded.fork(snapshot.snapshot_id);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('timed out after 1000 ms');
    // The hook runs in git's process group, so the timeout must take the hook down with it. A heartbeat that stops
    // growing proves the hook is not executing, whether it was reaped or left as a zombie.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const first = existsSync(heartbeat) ? readFileSync(heartbeat, 'utf8').length : 0;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const second = existsSync(heartbeat) ? readFileSync(heartbeat, 'utf8').length : 0;
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(first);
    const worktrees = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '));
    expect(worktrees).toHaveLength(1);
    expect(bounded.list().branches).toEqual([]);
    const sandboxDir = join(repo, '.omc', 'sandboxes');
    expect(existsSync(sandboxDir) ? readdirSync(sandboxDir) : []).toEqual([]);
  });
});
