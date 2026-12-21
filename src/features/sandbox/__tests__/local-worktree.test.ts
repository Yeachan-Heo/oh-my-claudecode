import { execFileSync, spawn } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryPathFor } from '../local-worktree.js';
import { lockPathFor, withFileLockSync } from '../../../lib/file-lock.js';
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

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

  it('follows a recorded symlink before removing a worktree', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const outside = join(mkdtempSync(join(tmpdir(), 'omc-sandbox-link-target-')), 'checkout');
    git(repo, ['worktree', 'add', '--detach', outside, 'HEAD']);
    const link = join(dirname(branch.location), 'evil');
    symlinkSync(outside, link);
    const registryPath = registryPathFor(repo);
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, Record<string, unknown>> };
    registry.branches.evil = { ...registry.branches[branch.branch_isolation_id], branch_isolation_id: 'evil', location: link };
    writeFileSync(registryPath, JSON.stringify(registry));

    try {
      expect(codeOf(() => provider.destroy('evil'))).toBe('unsafe_branch_location');
      expect(existsSync(join(outside, 'a.txt'))).toBe(true);
      expect(existsSync(branch.location)).toBe(true);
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

  it('keeps the holder until a failed checkpoint-ref deletion can be retried', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const ref = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/checkpoints/']).trim();
    const lock = join(repo, '.git', `${ref}.lock`);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, '');

    expect(codeOf(() => provider.release(snapshot.snapshot_id))).toBe('git_failed');
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);

    rmSync(lock);
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
    expect(provider.list().snapshots).toEqual([]);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
  });

  it('restores the checkpoint ref when saving the release fails', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const ref = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/checkpoints/']).trim();
    const temporary = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(temporary, { recursive: true });

    expect(() => provider.release(snapshot.snapshot_id)).toThrow();
    expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/checkpoints/']).trim()).toBe(ref);
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);

    rmSync(temporary, { recursive: true, force: true });
    expect(provider.release(snapshot.snapshot_id)).toBe(true);
    expect(provider.list().snapshots).toEqual([]);
  });

  it('refuses a snapshot of an undeclared embedded git repository', () => {
    initRepo(join(repo, 'vendor'));
    const provider = createLocalWorktreeProvider(repo);
    expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe(
      'fidelity_unavailable',
    );
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
  });

  it('counts the holders of one checkpoint across linked worktrees', () => {
    // The same tree from both worktrees gives the same shadow commit; the shared registry must keep its ref until the
    // last worktree releases it.
    rmSync(join(repo, 'b.txt'));
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.omc/\n');
    const linkedParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-linked-'));
    const linked = join(linkedParent, 'worktree');
    git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
    try {
      withFixedCommitClock(() => {
        const main = createLocalWorktreeProvider(repo);
        const other = createLocalWorktreeProvider(linked);
        const first = main.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        const second = other.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        expect(second.snapshot_id).toBe(first.snapshot_id);

        expect(main.release(first.snapshot_id)).toBe(true);
        expect(other.list().snapshots.map((item) => item.snapshot_id)).toEqual([first.snapshot_id]);
        expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).not.toBe('');

        expect(other.release(second.snapshot_id)).toBe(true);
        expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
      });
    } finally {
      git(repo, ['worktree', 'remove', '--force', linked]);
      rmSync(linkedParent, { recursive: true, force: true });
    }
  });

  it('creates the checkpoint ref while it holds the registry lock', async () => {
    const registryPath = registryPathFor(repo);
    const marker = join(repo, '..', `snapshot-started-${process.pid}`);
    const moduleUrl = new URL('../local-worktree.ts', import.meta.url).href;
    const script = `
      import { writeFileSync } from 'node:fs';
      import { createLocalWorktreeProvider, LOCAL_WORKTREE_HANDLE } from ${JSON.stringify(moduleUrl)};
      writeFileSync(${JSON.stringify(marker)}, 'ready');
      createLocalWorktreeProvider(${JSON.stringify(repo)}).snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    `;
    let child: ReturnType<typeof spawn> | undefined;
    let refDuringLock = '';
    try {
      // Hold the registry lock, then start a snapshot in another process. The child writes the marker before it takes a
      // snapshot; if the checkpoint were created outside the lock, its ref would appear while this lock is still held.
      withFileLockSync(lockPathFor(registryPath), () => {
        child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
          cwd: process.cwd(),
          env: process.env,
          stdio: 'ignore',
        });
        const markerDeadline = Date.now() + 5000;
        while (Date.now() < markerDeadline && !existsSync(marker)) sleepSync(25);
        expect(existsSync(marker), 'the child reached the snapshot call').toBe(true);

        const refDeadline = Date.now() + 500;
        while (Date.now() < refDeadline && refDuringLock === '') {
          refDuringLock = git(repo, ['for-each-ref', 'refs/omc/checkpoints/']);
          if (refDuringLock === '') sleepSync(25);
        }
      });

      await new Promise<void>((resolve, reject) => {
        child!.once('error', reject);
        child!.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`snapshot child exited ${code}`))));
      });
      expect(refDuringLock).toBe('');
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).not.toBe('');
    } finally {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      rmSync(marker, { force: true });
    }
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

  it('keeps submodule registries apart and refuses a snapshot that cannot hold submodule contents', () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-submodules-')));
    try {
      const subA = join(workspace, 'sub-a');
      const subB = join(workspace, 'sub-b');
      initRepo(subA);
      initRepo(subB);
      const superRepo = join(workspace, 'super');
      initRepo(superRepo);
      git(superRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subA, 'a']);
      git(superRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subB, 'b']);
      git(superRepo, ['commit', '-q', '-m', 'submodules']);

      expect(registryPathFor(join(superRepo, 'a'))).not.toBe(registryPathFor(join(superRepo, 'b')));
      expect(codeOf(() => createLocalWorktreeProvider(superRepo).snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe(
        'fidelity_unavailable',
      );

      const providerA = createLocalWorktreeProvider(join(superRepo, 'a'));
      const providerB = createLocalWorktreeProvider(join(superRepo, 'b'));
      const snapshotA = providerA.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(providerB.list().snapshots).toEqual([]);
      expect(providerA.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshotA.snapshot_id]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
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
