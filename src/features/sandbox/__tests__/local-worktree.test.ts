import { execFileSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cryptoState = vi.hoisted(() => ({ nextBranchBytes: null as Buffer | null }));
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomBytes: (size: number) => cryptoState.nextBranchBytes ?? actual.randomBytes(size),
  };
});
const lockHook = vi.hoisted(() => ({
  onAcquire: null as (() => void) | null,
  everyAcquire: null as ((path: string) => void) | null,
  observed: [] as string[],
}));
const osState = vi.hoisted(() => ({ userHomedir: null as string | null, home: null as string | null }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    homedir: () => osState.home ?? actual.homedir(),
    userInfo: () => {
      const info = actual.userInfo();
      return osState.userHomedir ? { ...info, homedir: osState.userHomedir } : info;
    },
  };
});
vi.mock('../../../lib/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/file-lock.js')>();
  return {
    ...actual,
    acquireFileLockSync: (path: string, opts?: Parameters<typeof actual.acquireFileLockSync>[1]) => {
      const handle = actual.acquireFileLockSync(path, opts);
      lockHook.observed.push(path);
      lockHook.everyAcquire?.(path);
      const hook = lockHook.onAcquire;
      if (hook) {
        lockHook.onAcquire = null;
        hook();
      }
      return handle;
    },
  };
});
import {
  LOCAL_WORKTREE_HANDLE,
  createLocalWorktreeProvider,
  registryPathFor,
  sandboxLockPathFor,
} from '../local-worktree.js';
import { SandboxError } from '../spi.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'owner@example.invalid']);
  git(dir, ['config', 'user.name', 'owner']);
  writeFileSync(join(dir, 'a.txt'), 'original\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-q', '-m', 'init']);
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
}

/** Runs `fn` with a fixed commit clock, so the same tree and parent give the same shadow commit. */
function withFixedCommitClock(fn: () => void): void {
  const saved = { author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE };
  process.env.GIT_AUTHOR_DATE = '1700000000 +0000';
  process.env.GIT_COMMITTER_DATE = '1700000000 +0000';
  try {
    fn();
  } finally {
    if (saved.author === undefined) delete process.env.GIT_AUTHOR_DATE;
    else process.env.GIT_AUTHOR_DATE = saved.author;
    if (saved.committer === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = saved.committer;
  }
}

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

  it('destroys a branch whose worktree was deleted by hand without pruning other missing worktrees', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const missingParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-missing-'));
    const missing = join(missingParent, 'checkout');
    git(repo, ['worktree', 'add', '--detach', missing, 'HEAD']);
    rmSync(missing, { recursive: true, force: true });
    rmSync(branch.location, { recursive: true, force: true });

    try {
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);

      const worktrees = git(repo, ['worktree', 'list', '--porcelain']);
      expect(worktrees).not.toContain(branch.location);
      expect(worktrees).toContain(missing);
      expect(provider.list().branches).toEqual([]);
      expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
    } finally {
      rmSync(missingParent, { recursive: true, force: true });
    }
  });

  it('refuses a relative branch location before removing a worktree', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const registryPath = registryPathFor(repo);
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, { location: string }> };
    registry.branches[branch.branch_isolation_id]!.location = 'outside';
    writeFileSync(registryPath, JSON.stringify(registry));
    const previousCwd = process.cwd();
    process.chdir(dirname(branch.location));
    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('keeps the branch record when removing a locked missing worktree fails', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    git(repo, ['worktree', 'lock', branch.location]);
    rmSync(branch.location, { recursive: true, force: true });

    expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('git_failed');
    expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([branch.branch_isolation_id]);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain(branch.location);

    git(repo, ['worktree', 'unlock', branch.location]);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
  });

  it('keeps release and destroy retryable when shadow-ref deletion fails', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const fullCommit = git(repo, ['rev-parse', `${snapshot.snapshot_id}^{commit}`]);
    const lockPath = join(repo, '.git', 'refs', 'omc', 'checkpoints', `${fullCommit}.lock`);
    mkdirSync(dirname(lockPath), { recursive: true });

    writeFileSync(lockPath, '');
    try {
      expect(codeOf(() => provider.release(snapshot.snapshot_id))).toBe('git_failed');
    } finally {
      rmSync(lockPath, { force: true });
    }
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');

    const second = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(second.snapshot_id);
    expect(provider.release(second.snapshot_id)).toBe(true);
    const secondCommit = git(repo, ['rev-parse', `${second.snapshot_id}^{commit}`]);
    const secondLock = join(repo, '.git', 'refs', 'omc', 'checkpoints', `${secondCommit}.lock`);
    writeFileSync(secondLock, '');
    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('git_failed');
    } finally {
      rmSync(secondLock, { force: true });
    }
    expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([branch.branch_isolation_id]);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    expect(provider.release(second.snapshot_id)).toBe(false);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
  });

  it.skipIf(process.platform === 'win32')('refuses to destroy a branch whose location reaches outside through a symlink', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const sandboxesRoot = join(branch.location, '..');
    const outside = mkdtempSync(join(tmpdir(), 'omc-sandbox-symlink-'));
    const outsideCheckout = join(outside, 'checkout');
    git(repo, ['worktree', 'add', '--detach', outsideCheckout, 'HEAD']);
    writeFileSync(join(outsideCheckout, 'keep.txt'), 'keep\n');
    const link = join(sandboxesRoot, 'link');
    symlinkSync(outside, link);
    const registryPath = registryPathFor(repo);
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, { location: string }> };
    registry.branches[branch.branch_isolation_id]!.location = join(link, 'checkout');
    writeFileSync(registryPath, JSON.stringify(registry));

    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
      expect(existsSync(join(outsideCheckout, 'keep.txt'))).toBe(true);
    } finally {
      unlinkSync(link);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('removes the worktree when git worktree add fails in a checkout hook', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    try {
      expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('git_failed');
    } finally {
      rmSync(hook, { force: true });
    }

    expect(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
    expect(provider.list().branches).toEqual([]);
  });

  it('restores the shadow ref and keeps records when release cannot save the registry', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(dirname(blocker), { recursive: true });
    mkdirSync(blocker);
    try {
      expect(() => provider.release(snapshot.snapshot_id)).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toContain(snapshot.snapshot_id);
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
  });

  it('restores the shadow ref and keeps records when destroy cannot save the registry', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(dirname(blocker), { recursive: true });
    mkdirSync(blocker);
    try {
      expect(() => provider.destroy(branch.branch_isolation_id)).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toContain(snapshot.snapshot_id);
    expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([branch.branch_isolation_id]);
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    expect(provider.list()).toEqual({ snapshots: [], branches: [] });
  });

  it('keeps refs apart for registries under different OMC_STATE_DIR roots', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-state-'));
    const stateA = join(stateParent, 'a');
    const stateB = join(stateParent, 'b');
    mkdirSync(stateA);
    mkdirSync(stateB);
    const previousStateDir = process.env.OMC_STATE_DIR;
    try {
      process.env.OMC_STATE_DIR = stateA;
      const providerA = createLocalWorktreeProvider(repo);
      process.env.OMC_STATE_DIR = stateB;
      const providerB = createLocalWorktreeProvider(repo);
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;

      let snapshotA!: ReturnType<typeof providerA.snapshot>;
      let snapshotB!: ReturnType<typeof providerB.snapshot>;
      withFixedCommitClock(() => {
        snapshotA = providerA.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        snapshotB = providerB.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      });

      expect(snapshotA.snapshot_id).not.toBe(snapshotB.snapshot_id);
      expect(providerA.release(snapshotA.snapshot_id)).toBe(true);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toContain(snapshotB.snapshot_id);
      const branch = providerB.fork(snapshotB.snapshot_id);
      expect(readFileSync(join(branch.location, 'a.txt'), 'utf8')).toBe('original\n');
      providerB.destroy(branch.branch_isolation_id);
      expect(providerB.release(snapshotB.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('unregisters a branch worktree whose path contains a newline', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-newline-'));
    const stateDir = join(stateParent, 'state\nline');
    mkdirSync(stateDir);
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      expect(branch.location).toContain('\n');

      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      expect(git(repo, ['worktree', 'list', '--porcelain', '-z'])).not.toContain(branch.location);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it('keeps the shadow ref of another linked worktree when a snapshot is released', () => {
    const linkedParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-linked-'));
    const linked = join(linkedParent, 'linked');
    writeFileSync(join(repo, 'b.txt'), 'untracked\n');
    git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
    writeFileSync(join(linked, 'b.txt'), 'untracked\n');
    try {
      const mainProvider = createLocalWorktreeProvider(repo);
      const linkedProvider = createLocalWorktreeProvider(linked);
      let mainSnapshot!: ReturnType<typeof mainProvider.snapshot>;
      let linkedSnapshot!: ReturnType<typeof linkedProvider.snapshot>;
      withFixedCommitClock(() => {
        mainSnapshot = mainProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        linkedSnapshot = linkedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      });

      mainProvider.release(mainSnapshot.snapshot_id);

      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toContain(linkedSnapshot.snapshot_id);
      const branch = linkedProvider.fork(linkedSnapshot.snapshot_id);
      expect(readFileSync(join(branch.location, 'a.txt'), 'utf8')).toBe('original\n');
      linkedProvider.destroy(branch.branch_isolation_id);
      linkedProvider.release(linkedSnapshot.snapshot_id);
    } finally {
      rmSync(linkedParent, { recursive: true, force: true });
    }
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
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).not.toBe('');

    provider.destroy(second.branch_isolation_id);
    provider.release(snapshot.snapshot_id);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('snapshot_not_found');
    expect(() => provider.release(snapshot.snapshot_id)).not.toThrow();
  });

  it('re-acquires the parent holder after release and keeps the snapshot when a branch is destroyed', () => {
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.omc/\n');
    withFixedCommitClock(() => {
      const provider = createLocalWorktreeProvider(repo);
      const first = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(first.snapshot_id);
      expect(provider.release(first.snapshot_id)).toBe(true);

      const second = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(second.snapshot_id).toBe(first.snapshot_id);
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);

      expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([first.snapshot_id]);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toContain(first.snapshot_id);
      expect(provider.release(first.snapshot_id)).toBe(true);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    });
  });

  it('refuses to fork a snapshot whose tree contains a submodule', () => {
    mkdirSync(join(repo, 'sub'));
    const head = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`]);
    git(repo, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.invalid', 'commit', '-q', '-m', 'add sub']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('submodules_unsupported');
    expect(provider.list().branches).toEqual([]);
    expect(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
  });

  it('refuses to destroy a branch that holds only a nested snapshot registry', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const nestedProvider = createLocalWorktreeProvider(outer.location);
    const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
    expect(nestedProvider.list().snapshots.map((item) => item.snapshot_id)).toEqual([nestedSnapshot.snapshot_id]);
    expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([outer.branch_isolation_id]);

    expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('refuses to destroy a branch containing a child repo under state/sandbox', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const child = join(outer.location, 'state', 'sandbox', 'child');
    initRepo(child);
    const childProvider = createLocalWorktreeProvider(child);
    const childSnapshot = childProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
    expect(existsSync(join(child, 'a.txt'))).toBe(true);
    expect(childProvider.list().snapshots.map((item) => item.snapshot_id)).toEqual([childSnapshot.snapshot_id]);
    expect(childProvider.release(childSnapshot.snapshot_id)).toBe(true);
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('refuses to destroy a branch holding a nested registry under OMC_STATE_DIR', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(outer.location, 'custom-state');
    try {
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
    }
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses to destroy a branch holding a nested registry under a symlinked external OMC_STATE_DIR', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-alias-'));
    const realState = join(stateParent, 'real');
    mkdirSync(realState);
    const linkState = join(stateParent, 'link');
    symlinkSync(realState, linkState);
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = linkState;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it('refuses to destroy a branch while an external nested first-update lock exists', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-external-lock-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateParent;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      const lockPath = sandboxLockPathFor(registryPathFor(outer.location));
      expect(lockPath.startsWith(outer.location)).toBe(false);
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
      try {
        expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
      } finally {
        rmSync(lockPath, { force: true });
      }
      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it('reaps a stale nested sandbox update lock before destroying', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const lockPath = sandboxLockPathFor(registryPathFor(outer.location));
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, timestamp: 0 }));
    const old = new Date(Date.now() - 120_000);
    utimesSync(lockPath, old, old);

    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('refuses to destroy a branch while a nested sandbox update lock exists', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const lockPath = sandboxLockPathFor(registryPathFor(outer.location));
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
    try {
      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
    } finally {
      rmSync(lockPath, { force: true });
    }
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('ignores non-generated registry filenames inside branch checkouts', () => {
    mkdirSync(join(repo, 'state', 'sandbox'), { recursive: true });
    writeFileSync(join(repo, 'state', 'sandbox', 'registry-fixture.json'), '{}\n');
    git(repo, ['add', 'state/sandbox/registry-fixture.json']);
    git(repo, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.invalid', 'commit', '-q', '-m', 'add fixture']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);

    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  for (const setting of [null, 'true'] as const) {
    it.skipIf(process.platform === 'win32')(`forks a symlink snapshot when core.symlinks is ${setting ?? 'unset'}`, () => {
      if (setting !== null) git(repo, ['config', 'core.symlinks', setting]);
      writeFileSync(join(repo, 'target.txt'), 'target\n');
      git(repo, ['add', 'target.txt']);
      symlinkSync('target.txt', join(repo, 'link.txt'));
      git(repo, ['add', 'link.txt']);
      git(repo, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.invalid', 'commit', '-q', '-m', 'add symlink']);
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      const branch = provider.fork(snapshot.snapshot_id);
      expect(lstatSync(join(branch.location, 'link.txt')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(branch.location, 'link.txt'))).toBe('target.txt');
      expect(readFileSync(join(branch.location, 'link.txt'), 'utf8')).toBe('target\n');
      provider.destroy(branch.branch_isolation_id);
      provider.release(snapshot.snapshot_id);
    });
  }

  it.skipIf(process.platform === 'win32')('shares one lock path for symlinked aliases of a registry', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-lock-alias-'));
    const realState = join(stateParent, 'real');
    mkdirSync(realState);
    const linkState = join(stateParent, 'link');
    symlinkSync(realState, linkState);
    const previousStateDir = process.env.OMC_STATE_DIR;
    try {
      process.env.OMC_STATE_DIR = realState;
      const realRegistry = registryPathFor(repo);
      process.env.OMC_STATE_DIR = linkState;
      const linkRegistry = registryPathFor(repo);
      expect(linkRegistry).not.toBe(realRegistry);
      expect(sandboxLockPathFor(linkRegistry)).toBe(sandboxLockPathFor(realRegistry));
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it('uses a user-scoped shared lock directory independent of TMPDIR', () => {
    const lockPath = sandboxLockPathFor('/tmp/example-registry.json');
    const parent = basename(dirname(lockPath));
    if (typeof process.getuid === 'function') expect(parent).toBe(`uid-${process.getuid()}`);
    else expect(parent).toMatch(/^[0-9a-f]{16}$/);
    expect(lockPath).toContain('sandbox-locks');
    const previousTmpdir = process.env.TMPDIR;
    try {
      process.env.TMPDIR = '/tmp/omc-lock-one';
      const first = sandboxLockPathFor('/tmp/example-registry.json');
      process.env.TMPDIR = '/tmp/omc-lock-two';
      const second = sandboxLockPathFor('/tmp/example-registry.json');
      expect(second).toBe(first);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
  });

  it('falls back to a writable home when the account home cannot be used', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-lock-home-'));
    const blocker = join(stateParent, 'blocker');
    writeFileSync(blocker, 'not a directory\n');
    const writableHome = join(stateParent, 'home');
    mkdirSync(writableHome);
    const previous = { ...osState };
    try {
      osState.userHomedir = join(blocker, 'unusable');
      osState.home = writableHome;
      const lockPath = sandboxLockPathFor('/tmp/example-registry.json');
      expect(lockPath.startsWith(join(writableHome, '.omc', 'sandbox-locks'))).toBe(true);

      osState.home = join(blocker, 'also-unusable');
      const fallbackLockPath = sandboxLockPathFor('/tmp/example-registry.json');
      expect(basename(dirname(fallbackLockPath))).toMatch(/^omc-sandbox-locks-/);
    } finally {
      osState.userHomedir = previous.userHomedir;
      osState.home = previous.home;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('deduplicates nested locks reached through a symlinked state path', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const realState = join(outer.location, 'real-omc');
    mkdirSync(realState, { recursive: true });
    symlinkSync('real-omc', join(outer.location, '.omc'));
    const nestedProvider = createLocalWorktreeProvider(outer.location);
    const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('blocks destruction when an aliased child repo holds its canonical lock', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-child-alias-'));
    const realState = join(stateParent, 'real');
    mkdirSync(realState);
    const linkState = join(stateParent, 'link');
    symlinkSync(realState, linkState);
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = linkState;
    let lockPath = '';
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      const child = join(outer.location, 'child');
      mkdirSync(child, { recursive: true });
      git(child, ['init', '-q']);
      lockPath = sandboxLockPathFor(registryPathFor(realpathSync(child)));
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));

      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
      rmSync(lockPath, { force: true });
      lockPath = '';
      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      if (lockPath) rmSync(lockPath, { force: true });
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it('refuses destruction when a new child repo appears with an active lock during scanning', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    let lockPath = '';
    lockHook.onAcquire = () => {
      const child = join(outer.location, 'child');
      mkdirSync(child, { recursive: true });
      git(child, ['init', '-q']);
      lockPath = sandboxLockPathFor(registryPathFor(child));
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
    };
    try {
      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
    } finally {
      lockHook.onAcquire = null;
      if (lockPath) rmSync(lockPath, { force: true });
    }
    expect(lockPath).not.toBe('');
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('refuses destruction when the nested repository set never stops changing', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    writeFileSync(join(outer.location, 'keep.txt'), 'keep\n');
    let childIndex = 0;
    lockHook.observed.length = 0;
    lockHook.everyAcquire = () => {
      const child = join(outer.location, 'growing', `child-${childIndex += 1}`);
      mkdirSync(child, { recursive: true });
      git(child, ['init', '-q']);
    };
    try {
      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
    } finally {
      lockHook.everyAcquire = null;
    }

    const acquired = [...new Set(lockHook.observed)];
    expect(acquired.length).toBeGreaterThanOrEqual(8);
    for (const lockPath of acquired) expect(existsSync(lockPath)).toBe(false);
    expect(readFileSync(join(outer.location, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([outer.branch_isolation_id]);
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
    const registry = JSON.parse(readFileSync(registryPathFor(repo), 'utf8')) as {
      snapshots: Record<string, { holders: string[] }>;
    };
    const records = Object.values(registry.snapshots);
    expect(records).toHaveLength(1);
    expect(records[0].holders).toEqual(expect.arrayContaining(['parent', `branch:${outer.branch_isolation_id}`]));
  });

  it('locks nested child repository registries before their first snapshot', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const child = join(outer.location, 'child');
    mkdirSync(child, { recursive: true });
    git(child, ['init', '-q']);
    const childLock = sandboxLockPathFor(registryPathFor(child));
    lockHook.observed.length = 0;

    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(lockHook.observed).toContain(childLock);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses to fork a symlink snapshot when core.symlinks is disabled', () => {
    writeFileSync(join(repo, 'target.txt'), 'target\n');
    git(repo, ['add', 'target.txt']);
    symlinkSync('target.txt', join(repo, 'link.txt'));
    git(repo, ['add', 'link.txt']);
    git(repo, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.invalid', 'commit', '-q', '-m', 'add symlink']);
    git(repo, ['config', 'core.symlinks', 'false']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('symlinks_unsupported');
    expect(provider.list().branches).toEqual([]);
    provider.release(snapshot.snapshot_id);
  });

  it('releases a nested snapshot after an outer destroy across state-root settings', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-cross-root-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      process.env.OMC_STATE_DIR = stateParent;
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;

      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      expect(existsSync(outer.location)).toBe(false);
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
      expect(nestedProvider.list().snapshots).toEqual([]);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it('restores a nested shadow ref when cross-root release cannot save its registry', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-cross-root-rollback-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    let blocker = '';
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      process.env.OMC_STATE_DIR = stateParent;
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedRegistryPath = registryPathFor(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;

      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      const refsBefore = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/checkpoints/']);
      blocker = `${nestedRegistryPath}.${process.pid}.tmp`;
      mkdirSync(blocker);
      expect(() => nestedProvider.release(nestedSnapshot.snapshot_id)).toThrow();
      expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/checkpoints/'])).toBe(refsBefore);
      expect(nestedProvider.list().snapshots.map((item) => item.snapshot_id)).toEqual([nestedSnapshot.snapshot_id]);

      rmSync(blocker, { recursive: true, force: true });
      blocker = '';
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      if (blocker) rmSync(blocker, { recursive: true, force: true });
      rmSync(stateParent, { recursive: true, force: true });
    }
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
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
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
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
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

  it('refuses to destroy a branch holding a centralized nested snapshot registry', () => {
    const stateParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-central-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateParent;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const outer = provider.fork(snapshot.snapshot_id);
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
      expect(nestedProvider.list().snapshots.map((item) => item.snapshot_id)).toEqual([nestedSnapshot.snapshot_id]);
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
      expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(stateParent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('excludes state paths reached through a symlinked OMC_STATE_DIR', () => {
    mkdirSync(join(repo, 'state'));
    symlinkSync('state', join(repo, 'state-link'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(repo, 'state-link');
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const paths = git(repo, ['ls-tree', '-r', '--name-only', snapshot.rootfs_digest]).split('\n');
      expect(paths.some((path) => path.startsWith('state/'))).toBe(false);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
    }
  });

  it('refuses to destroy a branch that contains a nested sandbox worktree', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const nestedProvider = createLocalWorktreeProvider(outer.location);
    const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const nestedBranch = nestedProvider.fork(nestedSnapshot.snapshot_id);
    expect(nestedBranch.location).toContain(outer.location);
    writeFileSync(join(nestedBranch.location, 'keep.txt'), 'keep\n');

    try {
      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_worktrees');
      expect(existsSync(join(nestedBranch.location, 'keep.txt'))).toBe(true);
      expect(git(repo, ['worktree', 'list', '--porcelain', '-z'])).toContain(nestedBranch.location);
    } finally {
      nestedProvider.destroy(nestedBranch.branch_isolation_id);
      nestedProvider.release(nestedSnapshot.snapshot_id);
    }
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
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

  it('removes the new ref when the registry cannot be saved after snapshot', () => {
    const provider = createLocalWorktreeProvider(repo);
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(dirname(blocker), { recursive: true });
    mkdirSync(blocker);
    try {
      expect(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' })).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    expect(provider.list().snapshots).toEqual([]);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
  });

  it('keeps an existing snapshot ref when a repeat snapshot cannot be saved', () => {
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.omc/\n');
    withFixedCommitClock(() => {
      const provider = createLocalWorktreeProvider(repo);
      const first = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
      mkdirSync(blocker);
      try {
        expect(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' })).toThrow();
      } finally {
        rmSync(blocker, { recursive: true, force: true });
      }

      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toContain(first.snapshot_id);
      expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([first.snapshot_id]);
    });
  });

  it('materializes captured files outside the sparse-checkout cone in a fork', () => {
    mkdirSync(join(repo, 'outside'));
    writeFileSync(join(repo, 'outside', 'f.txt'), 'original\n');
    git(repo, ['add', 'outside']);
    git(repo, ['-c', 'user.name=owner', '-c', 'user.email=owner@example.invalid', 'commit', '-q', '-m', 'add outside']);
    git(repo, ['sparse-checkout', 'init', '--cone']);
    git(repo, ['sparse-checkout', 'set', '--cone']);
    mkdirSync(join(repo, 'outside'));
    writeFileSync(join(repo, 'outside', 'f.txt'), 'present\n');
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const branch = provider.fork(snapshot.snapshot_id);
    expect(readFileSync(join(branch.location, 'outside', 'f.txt'), 'utf8')).toBe('present\n');
    provider.destroy(branch.branch_isolation_id);
    provider.release(snapshot.snapshot_id);
  });

  it('refuses to destroy when a child repository saves its first snapshot during nested lock acquisition', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const child = join(outer.location, 'child');
    mkdirSync(child, { recursive: true });
    git(child, ['init', '-q']);
    git(child, ['config', 'user.email', 'owner@example.invalid']);
    git(child, ['config', 'user.name', 'owner']);
    writeFileSync(join(child, 'child.txt'), 'child\n');
    git(child, ['add', 'child.txt']);
    git(child, ['commit', '-q', '-m', 'child init']);
    const childProvider = createLocalWorktreeProvider(child);
    let childSnapshotId = '';
    lockHook.onAcquire = () => {
      childSnapshotId = childProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id;
    };
    try {
      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
    } finally {
      lockHook.onAcquire = null;
    }
    expect(childSnapshotId).not.toBe('');
    expect(childProvider.list().snapshots.map((item) => item.snapshot_id)).toEqual([childSnapshotId]);
    expect(childProvider.release(childSnapshotId)).toBe(true);
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('refuses to destroy a branch holding a nested registry under node_modules', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const outer = provider.fork(snapshot.snapshot_id);
    const previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(outer.location, 'node_modules', '.cache', 'omc');
    try {
      const nestedProvider = createLocalWorktreeProvider(outer.location);
      const nestedSnapshot = nestedProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(codeOf(() => provider.destroy(outer.branch_isolation_id))).toBe('nested_sandboxes');
      expect(nestedProvider.release(nestedSnapshot.snapshot_id)).toBe(true);
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
    }
    expect(provider.destroy(outer.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('preserves an existing registered fork when a generated id collides', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const bytes = Buffer.from([0xab, 0xcd, 0xef, 0x01, 0x02, 0x03]);
    cryptoState.nextBranchBytes = bytes;
    let first!: ReturnType<typeof provider.fork>;
    try {
      first = provider.fork(snapshot.snapshot_id);
    } finally {
      cryptoState.nextBranchBytes = null;
    }
    writeFileSync(join(first.location, 'sentinel.txt'), 'keep\n');
    cryptoState.nextBranchBytes = bytes;
    try {
      expect(() => provider.fork(snapshot.snapshot_id)).toThrow();
    } finally {
      cryptoState.nextBranchBytes = null;
    }

    expect(readFileSync(join(first.location, 'sentinel.txt'), 'utf8')).toBe('keep\n');
    expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([first.branch_isolation_id]);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain(first.location);
    rmSync(join(first.location, 'sentinel.txt'), { force: true });
    expect(provider.destroy(first.branch_isolation_id)).toBe(true);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
  });

  it('preserves a populated pre-existing fork destination when fork fails', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branchId = 'abcdef010203';
    cryptoState.nextBranchBytes = Buffer.from([0xab, 0xcd, 0xef, 0x01, 0x02, 0x03]);
    const location = join(repo, '.omc', 'sandboxes', branchId);
    mkdirSync(location, { recursive: true });
    writeFileSync(join(location, 'sentinel.txt'), 'keep\n');
    try {
      expect(() => provider.fork(snapshot.snapshot_id)).toThrow();
    } finally {
      cryptoState.nextBranchBytes = null;
    }

    expect(readFileSync(join(location, 'sentinel.txt'), 'utf8')).toBe('keep\n');
    expect(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
    expect(provider.list().branches).toEqual([]);
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
  });

  it('removes a fork registered in a pre-existing empty directory when the registry cannot be saved', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branchId = 'abcdef010203';
    cryptoState.nextBranchBytes = Buffer.from([0xab, 0xcd, 0xef, 0x01, 0x02, 0x03]);
    const location = join(repo, '.omc', 'sandboxes', branchId);
    mkdirSync(location, { recursive: true });
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(dirname(blocker), { recursive: true });
    mkdirSync(blocker);
    try {
      expect(() => provider.fork(snapshot.snapshot_id)).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
      cryptoState.nextBranchBytes = null;
    }

    expect(existsSync(location)).toBe(false);
    expect(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
    expect(provider.list().branches).toEqual([]);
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

    // A descriptor without its required fields must fail validation instead of crashing findSnapshot.
    const ref = 'abcd1111' + '0'.repeat(32);
    writeFileSync(
      registryPath,
      JSON.stringify({
        snapshots: { [ref]: { provider_id: 'local_worktree', native_ref: ref, descriptor: {}, holders: ['parent'] } },
        branches: {},
      }),
    );
    expect(codeOf(() => provider.fork('ffff'))).toBe('registry_invalid');
    expect(codeOf(() => provider.release('ffff'))).toBe('registry_invalid');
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
});
