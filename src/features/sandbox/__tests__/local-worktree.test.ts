import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryPathFor } from '../local-worktree.js';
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

/** Runs `run` with the file transport allowed, which git only honors from the config environment. */
function withFileProtocol(run: () => void): void {
  const saved = {
    count: process.env.GIT_CONFIG_COUNT,
    key: process.env.GIT_CONFIG_KEY_0,
    value: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
  process.env.GIT_CONFIG_VALUE_0 = 'always';
  try {
    run();
  } finally {
    if (saved.count === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = saved.count;
    if (saved.key === undefined) delete process.env.GIT_CONFIG_KEY_0;
    else process.env.GIT_CONFIG_KEY_0 = saved.key;
    if (saved.value === undefined) delete process.env.GIT_CONFIG_VALUE_0;
    else process.env.GIT_CONFIG_VALUE_0 = saved.value;
  }
}

/** Adds a local submodule at `modsub`. */
function withLocalSubmodule(repo: string, run: () => void): void {
  withFileProtocol(() => {
    const source = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-submodule-')));
    try {
      git(source, ['init', '-q']);
      git(source, ['config', 'user.email', 'owner@example.invalid']);
      git(source, ['config', 'user.name', 'owner']);
      writeFileSync(join(source, 's.txt'), 'submodule\n');
      git(source, ['add', 's.txt']);
      git(source, ['commit', '-q', '-m', 'init']);
      git(repo, ['submodule', 'add', '-q', source, 'modsub']);
      git(repo, ['commit', '-q', '-m', 'add submodule']);
      run();
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });
}

/** Adds a module and a nested module inside it, both at commits their origins never received. */
function withNestedUnpushedSubmodule(repo: string, run: () => void): void {
  withFileProtocol(() => {
    const upstream = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-upstream-')));
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-subwork-')));
    const nestedUpstream = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-nestedup-')));
    const nestedWork = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-nestedwork-')));
    try {
      for (const [base, clone] of [
        [upstream, join(work, 'repo')],
        [nestedUpstream, join(nestedWork, 'repo')],
      ]) {
        git(base, ['init', '-q', '--bare', join(base, 'origin.git')]);
        git(base, ['clone', '-q', join(base, 'origin.git'), clone]);
      }
      const source = join(work, 'repo');
      git(source, ['config', 'user.email', 'owner@example.invalid']);
      git(source, ['config', 'user.name', 'owner']);
      writeFileSync(join(source, 's.txt'), 'pushed\n');
      git(source, ['add', 's.txt']);
      git(source, ['commit', '-q', '-m', 'init']);
      git(source, ['push', '-q', 'origin', 'HEAD']);
      const nested = join(nestedWork, 'repo');
      git(nested, ['config', 'user.email', 'owner@example.invalid']);
      git(nested, ['config', 'user.name', 'owner']);
      writeFileSync(join(nested, 'n.txt'), 'pushed\n');
      git(nested, ['add', 'n.txt']);
      git(nested, ['commit', '-q', '-m', 'init']);
      git(nested, ['push', '-q', 'origin', 'HEAD']);

      git(repo, ['submodule', 'add', '-q', join(upstream, 'origin.git'), 'modsub']);
      const module = join(repo, 'modsub');
      git(module, ['config', 'user.email', 'owner@example.invalid']);
      git(module, ['config', 'user.name', 'owner']);
      git(module, ['submodule', 'add', '-q', join(nestedUpstream, 'origin.git'), 'nested']);
      const inner = join(module, 'nested');
      git(inner, ['config', 'user.email', 'owner@example.invalid']);
      git(inner, ['config', 'user.name', 'owner']);
      writeFileSync(join(inner, 'local.txt'), 'nested unpushed\n');
      git(inner, ['add', 'local.txt']);
      git(inner, ['commit', '-q', '-m', 'local']);
      git(module, ['add', 'nested']);
      git(module, ['commit', '-q', '-m', 'advance nested']);
      git(repo, ['add', 'modsub']);
      git(repo, ['commit', '-q', '-m', 'advance submodule']);
      run();
    } finally {
      for (const dir of [upstream, work, nestedUpstream, nestedWork]) rmSync(dir, { recursive: true, force: true });
    }
  });
}

/** Adds a submodule whose current commit exists only in the parent's checkout: it is never pushed to its origin. */
function withUnpushedSubmodule(repo: string, run: () => void): void {
  withFileProtocol(() => {
    const upstream = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-upstream-')));
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-subwork-')));
    try {
      git(upstream, ['init', '-q', '--bare', join(upstream, 'origin.git')]);
      git(work, ['clone', '-q', join(upstream, 'origin.git'), join(work, 'repo')]);
      const source = join(work, 'repo');
      git(source, ['config', 'user.email', 'owner@example.invalid']);
      git(source, ['config', 'user.name', 'owner']);
      writeFileSync(join(source, 's.txt'), 'pushed\n');
      git(source, ['add', 's.txt']);
      git(source, ['commit', '-q', '-m', 'init']);
      git(source, ['push', '-q', 'origin', 'HEAD']);

      git(repo, ['submodule', 'add', '-q', join(upstream, 'origin.git'), 'modsub']);
      const module = join(repo, 'modsub');
      git(module, ['config', 'user.email', 'owner@example.invalid']);
      git(module, ['config', 'user.name', 'owner']);
      writeFileSync(join(module, 'local.txt'), 'unpushed\n');
      git(module, ['add', 'local.txt']);
      git(module, ['commit', '-q', '-m', 'local']);
      git(repo, ['add', 'modsub']);
      git(repo, ['commit', '-q', '-m', 'advance submodule']);
      run();
    } finally {
      rmSync(upstream, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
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

  it('populates an initialized submodule in the fork', () => {
    withLocalSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 's.txt'), 'utf8')).toBe('submodule\n');
    });
  });

  it('refuses a snapshot while a submodule has uncommitted changes', () => {
    withLocalSubmodule(repo, () => {
      writeFileSync(join(repo, 'modsub', 'dirty.txt'), 'dirty\n');
      const provider = createLocalWorktreeProvider(repo);

      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('submodule_dirty');

      rmSync(join(repo, 'modsub', 'dirty.txt'), { force: true });
      expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);
    });
  });

  it('snapshots a clone whose submodules are not initialized', () => {
    withLocalSubmodule(repo, () => {
      const clone = join(realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-clone-'))), 'clone');
      git(dirname(clone), ['clone', '-q', repo, clone]);

      try {
        // The module directory is empty, and the provider's own `.omc` is untracked here: the superproject's status
        // must not be read as the module's.
        const provider = createLocalWorktreeProvider(clone);
        expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);
      } finally {
        rmSync(dirname(clone), { recursive: true, force: true });
      }
    });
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

  it('refuses a snapshot of an embedded repository', () => {
    // An untracked nested checkout becomes a gitlink in the tree, and no submodule declaration lets a fork restore it.
    const embedded = join(repo, 'embedded');
    mkdirSync(embedded);
    git(embedded, ['init', '-q']);
    git(embedded, ['config', 'user.email', 'owner@example.invalid']);
    git(embedded, ['config', 'user.name', 'owner']);
    writeFileSync(join(embedded, 'nested.txt'), 'nested\n');
    git(embedded, ['add', 'nested.txt']);
    git(embedded, ['commit', '-q', '-m', 'nested']);
    const provider = createLocalWorktreeProvider(repo);

    expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('embedded_repository');
    expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).toBe('');
  });

  it('snapshots while a sandbox checkout is on an orphan branch', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    // The checkout has no commit, so a staging pass that visited it would fail the next snapshot.
    git(branch.location, ['switch', '--orphan', 'orphan-branch']);

    expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);
  });

  it('reads submodule declarations from the snapshot tree', () => {
    withLocalSubmodule(repo, () => {
      // A non-cone sparse checkout that keeps the module but leaves `.gitmodules` out of the working tree.
      git(repo, ['sparse-checkout', 'init', '--no-cone']);
      git(repo, ['sparse-checkout', 'set', '--no-cone', '/*', '!/.gitmodules']);
      expect(existsSync(join(repo, '.gitmodules'))).toBe(false);

      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 's.txt'), 'utf8')).toBe('submodule\n');
    });
  });

  it('materializes a submodule whose update strategy is none', () => {
    withLocalSubmodule(repo, () => {
      git(repo, ['config', 'submodule.modsub.update', 'none']);
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 's.txt'), 'utf8')).toBe('submodule\n');
    });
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

  it('materializes a submodule at an unpushed local commit', () => {
    withUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 'local.txt'), 'utf8')).toBe('unpushed\n');
    });
  });

  it('keeps the submodule objects a fork borrowed from the parent', () => {
    withUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      // The parent drops the unpushed commit and prunes it; the branch must not depend on the parent's object store.
      git(join(repo, 'modsub'), ['reset', '--hard', 'HEAD~1']);
      git(join(repo, 'modsub'), ['reflog', 'expire', '--expire=now', '--all']);
      git(join(repo, 'modsub'), ['gc', '--prune=now']);

      expect(git(join(branch.location, 'modsub'), ['status', '--porcelain'])).toBe('');
      expect(readFileSync(join(branch.location, 'modsub', 'local.txt'), 'utf8')).toBe('unpushed\n');
    });
  });

  it('refuses a snapshot of a newly added submodule with uncommitted changes', () => {
    withFileProtocol(() => {
      const source = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-submodule-')));
      try {
        git(source, ['init', '-q']);
        git(source, ['config', 'user.email', 'owner@example.invalid']);
        git(source, ['config', 'user.name', 'owner']);
        writeFileSync(join(source, 's.txt'), 'submodule\n');
        git(source, ['add', 's.txt']);
        git(source, ['commit', '-q', '-m', 'init']);
        git(repo, ['submodule', 'add', '-q', source, 'modsub']);
        // The gitlink and `.gitmodules` stay out of the real index, but the checkpoint stages them anyway.
        git(repo, ['reset', '-q']);
        writeFileSync(join(repo, 'modsub', 'dirty.txt'), 'dirty\n');

        const provider = createLocalWorktreeProvider(repo);

        expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('submodule_dirty');
      } finally {
        rmSync(source, { recursive: true, force: true });
      }
    });
  });

  it('keeps the submodule objects a snapshot captured after the parent prunes them', () => {
    withUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      // The parent drops the unpushed commit and prunes it before the first fork; the snapshot itself must pin it.
      git(join(repo, 'modsub'), ['reset', '--hard', 'HEAD~1']);
      git(join(repo, 'modsub'), ['reflog', 'expire', '--expire=now', '--all']);
      git(join(repo, 'modsub'), ['gc', '--prune=now']);

      const branch = provider.fork(snapshot.snapshot_id);
      expect(readFileSync(join(branch.location, 'modsub', 'local.txt'), 'utf8')).toBe('unpushed\n');

      // The last holder is gone, so the pin the snapshot took in the module is gone too.
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      expect(provider.release(snapshot.snapshot_id)).toBe(true);
      expect(git(join(repo, 'modsub'), ['for-each-ref', 'refs/omc/sandbox/'])).toBe('');
    });
  });

  it('refuses a snapshot with changes to a nested module whose ignore policy is all', () => {
    withLocalSubmodule(repo, () => {
      const nested = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-nested-')));
      try {
        git(nested, ['init', '-q']);
        git(nested, ['config', 'user.email', 'owner@example.invalid']);
        git(nested, ['config', 'user.name', 'owner']);
        writeFileSync(join(nested, 'n.txt'), 'nested\n');
        git(nested, ['add', 'n.txt']);
        git(nested, ['commit', '-q', '-m', 'init']);
        git(join(repo, 'modsub'), ['submodule', 'add', '-q', nested, 'nested']);
        git(join(repo, 'modsub'), ['config', 'user.email', 'owner@example.invalid']);
        git(join(repo, 'modsub'), ['config', 'user.name', 'owner']);
        git(join(repo, 'modsub'), ['commit', '-q', '-m', 'add nested']);
        git(repo, ['add', 'modsub']);
        git(repo, ['commit', '-q', '-m', 'advance submodule']);
        // The module's own policy must not hide the change the snapshot cannot capture.
        git(join(repo, 'modsub'), ['config', 'submodule.nested.ignore', 'all']);
        writeFileSync(join(repo, 'modsub', 'nested', 'dirty.txt'), 'dirty\n');

        const provider = createLocalWorktreeProvider(repo);

        expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('submodule_dirty');
      } finally {
        rmSync(nested, { recursive: true, force: true });
      }
    });
  });

  it('forks without a submodule whose checkout was deleted', () => {
    withLocalSubmodule(repo, () => {
      // `.gitmodules` still declares the module, but the tree no longer carries its gitlink.
      rmSync(join(repo, 'modsub'), { recursive: true, force: true });

      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(existsSync(join(branch.location, 'modsub'))).toBe(false);
    });
  });

  it('forks a module after the parent deinitialized it', () => {
    withUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      // `deinit` removes the checkout but keeps the module's object store, which the snapshot pinned the commit in.
      git(repo, ['submodule', 'deinit', '-f', 'modsub']);

      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 'local.txt'), 'utf8')).toBe('unpushed\n');
    });
  });

  it('materializes a nested submodule at an unpushed local commit', () => {
    withNestedUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 'nested', 'local.txt'), 'utf8')).toBe('nested unpushed\n');
    });
  });

  const writableOnFailure = process.getuid?.() === 0 ? it.skip : it;

  writableOnFailure('drops the module pins of a snapshot whose registry write fails', () => {
    withUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const registryDir = join(repo, '.omc', 'state', 'sandbox');
      mkdirSync(registryDir, { recursive: true });
      chmodSync(registryDir, 0o500);
      try {
        expect(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' })).toThrow();
      } finally {
        chmodSync(registryDir, 0o700);
      }

      expect(git(join(repo, 'modsub'), ['for-each-ref', 'refs/omc/sandbox/'])).toBe('');
    });
  });

  it('materializes a nested submodule from its own origin', () => {
    withNestedUnpushedSubmodule(repo, () => {
      // Both module commits reach their origins, so a fresh clone has no local store to borrow from.
      git(join(repo, 'modsub', 'nested'), ['push', '-q', 'origin', 'HEAD']);
      git(join(repo, 'modsub'), ['push', '-q', 'origin', 'HEAD']);
      const clone = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-clone-')));
      try {
        git(dirname(clone), ['clone', '-q', repo, clone]);

        const provider = createLocalWorktreeProvider(clone);
        const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        const branch = provider.fork(snapshot.snapshot_id);

        expect(readFileSync(join(branch.location, 'modsub', 'nested', 'local.txt'), 'utf8')).toBe('nested unpushed\n');
      } finally {
        rmSync(clone, { recursive: true, force: true });
      }
    });
  });

  it('pins a nested submodule commit in its own store', () => {
    withNestedUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      // The nested store keeps its own pin, so the nested commit survives a prune before the first fork.
      git(join(repo, 'modsub', 'nested'), ['reset', '--hard', 'HEAD~1']);
      git(join(repo, 'modsub', 'nested'), ['reflog', 'expire', '--expire=now', '--all']);
      git(join(repo, 'modsub', 'nested'), ['gc', '--prune=now']);

      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 'nested', 'local.txt'), 'utf8')).toBe('nested unpushed\n');
    });
  });

  it('drops the pins of a deinitialized module when the snapshot goes', () => {
    withUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      git(repo, ['submodule', 'deinit', '-f', 'modsub']);

      expect(provider.release(snapshot.snapshot_id)).toBe(true);
      expect(git(repo, ['--git-dir', join(repo, '.git', 'modules', 'modsub'), 'for-each-ref', 'refs/omc/sandbox/'])).toBe('');
    });
  });
});
