import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryPathFor } from '../local-worktree.js';
import { listCheckpoints } from '../../checkpoint/index.js';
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
function withFixedCommitClock<T>(fn: () => T): T {
  const saved = { author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE };
  process.env.GIT_AUTHOR_DATE = '1700000000 +0000';
  process.env.GIT_COMMITTER_DATE = '1700000000 +0000';
  try {
    return fn();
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

  it('rejects a snapshot when a submodule worktree has modified or untracked files', () => {
    const subSource = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-sub-')));
    try {
      git(subSource, ['init', '-q']);
      git(subSource, ['config', 'user.email', 'owner@example.invalid']);
      git(subSource, ['config', 'user.name', 'owner']);
      writeFileSync(join(subSource, 's.txt'), 'sub\n');
      git(subSource, ['add', 's.txt']);
      git(subSource, ['commit', '-q', '-m', 'init']);
      git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'mod']);
      git(repo, ['commit', '-q', '-m', 'add submodule']);

      const provider = createLocalWorktreeProvider(repo);
      const clean = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      writeFileSync(join(repo, 'mod', 's.txt'), 'changed\n');
      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('dirty_submodule');

      git(join(repo, 'mod'), ['checkout', '--', 's.txt']);
      writeFileSync(join(repo, 'mod', 'new.txt'), 'untracked\n');
      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('dirty_submodule');

      // A rejected snapshot creates no checkpoint: the one checkpoint ref is still the clean snapshot's.
      expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toContain(clean.snapshot_id);
      expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/omc/sandbox-checkpoints/']).split('\n')).toHaveLength(1);
    } finally {
      rmSync(subSource, { recursive: true, force: true });
    }
  });

  it('snapshots a submodule at a commit its remote has and rejects a local-only commit', () => {
    const subSource = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-sub-')));
    try {
      git(subSource, ['init', '-q']);
      git(subSource, ['config', 'user.email', 'owner@example.invalid']);
      git(subSource, ['config', 'user.name', 'owner']);
      writeFileSync(join(subSource, 's.txt'), 'sub\n');
      git(subSource, ['add', 's.txt']);
      git(subSource, ['commit', '-q', '-m', 'init']);
      const sourceBranch = git(subSource, ['rev-parse', '--abbrev-ref', 'HEAD']);
      git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'mod']);
      git(repo, ['commit', '-q', '-m', 'add submodule']);

      const provider = createLocalWorktreeProvider(repo);
      expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);

      // A different checked-out commit is recorded by the gitlink `git add -A` writes; it stays reproducible when
      // a remote-tracking ref contains it.
      writeFileSync(join(subSource, 'next.txt'), 'next\n');
      git(subSource, ['add', 'next.txt']);
      git(subSource, ['commit', '-q', '-m', 'next']);
      git(join(repo, 'mod'), ['-c', 'protocol.file.allow=always', 'fetch', '-q', 'origin']);
      git(join(repo, 'mod'), ['checkout', '-q', '--detach', `origin/${sourceBranch}`]);
      expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);

      // A commit only this clone has cannot be fetched by a fork from the submodule's origin.
      git(join(repo, 'mod'), ['-c', 'user.name=owner', '-c', 'user.email=owner@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'local']);
      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('unpublished_submodule');

      // Once the local commit is recorded in the superproject the status marker is a leading space, which the
      // trimmed listing may drop; the preflight must still check the submodule.
      git(repo, ['add', 'mod']);
      git(repo, ['commit', '-q', '-m', 'record local submodule']);
      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('unpublished_submodule');
    } finally {
      rmSync(subSource, { recursive: true, force: true });
    }
  });

  it('rejects a submodule commit only a secondary remote has', () => {
    const subSource = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-sub-')));
    const secondary = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-remote-')));
    try {
      for (const source of [subSource, secondary]) {
        git(source, ['init', '-q']);
        git(source, ['config', 'user.email', 'owner@example.invalid']);
        git(source, ['config', 'user.name', 'owner']);
        writeFileSync(join(source, 's.txt'), `${source}\n`);
        git(source, ['add', 's.txt']);
        git(source, ['commit', '-q', '-m', 'init']);
      }
      git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'mod']);
      git(repo, ['commit', '-q', '-m', 'add submodule']);
      const mod = join(repo, 'mod');
      git(mod, ['remote', 'add', 'secondary', secondary]);
      git(mod, ['-c', 'protocol.file.allow=always', 'fetch', '-q', 'secondary']);
      const secondaryHead = git(secondary, ['rev-parse', 'HEAD']);
      git(mod, ['checkout', '-q', '--detach', secondaryHead]);
      const provider = createLocalWorktreeProvider(repo);

      // The fork fetches from origin, which does not contain the secondary remote's commit.
      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('unpublished_submodule');
    } finally {
      rmSync(subSource, { recursive: true, force: true });
      rmSync(secondary, { recursive: true, force: true });
    }
  });

  it('snapshots a sparse checkout with the sandbox files outside its cone', () => {
    // The registry lock and the sandboxes directory sit under `.omc`, which is outside the cone and not ignored.
    git(repo, ['sparse-checkout', 'set', '--no-cone', '/a.txt']);
    const provider = createLocalWorktreeProvider(repo);

    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const paths = git(repo, ['ls-tree', '-r', '--name-only', snapshot.rootfs_digest]).split('\n').sort();
    expect(paths).toEqual(['a.txt', 'b.txt']);
  });

  it('keeps tracked files outside a sparse checkout cone in the snapshot', () => {
    mkdirSync(join(repo, 'omit'));
    writeFileSync(join(repo, 'omit', 'o.txt'), 'omitted\n');
    git(repo, ['add', 'omit/o.txt']);
    git(repo, ['commit', '-q', '-m', 'add omit']);
    git(repo, ['sparse-checkout', 'set', '--no-cone', '/a.txt']);
    expect(existsSync(join(repo, 'omit', 'o.txt'))).toBe(false);
    expect(git(repo, ['ls-files', '-v', 'omit/o.txt']).startsWith('S')).toBe(true);

    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const paths = git(repo, ['ls-tree', '-r', '--name-only', snapshot.rootfs_digest]).split('\n').sort();
    expect(paths).toEqual(['a.txt', 'b.txt', 'omit/o.txt']);
  });

  it('captures edits of a materialized skip-worktree file', () => {
    git(repo, ['update-index', '--skip-worktree', 'a.txt']);
    writeFileSync(join(repo, 'a.txt'), 'edited in a sparse bit\n');

    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(git(repo, ['show', `${snapshot.rootfs_digest}:a.txt`])).toBe('edited in a sparse bit');
  });

  it('forks every captured file of a sparse checkout', () => {
    // A legacy shared setting must move to the worktree config before the extension is enabled.
    git(repo, ['config', 'core.bare', 'false']);
    git(repo, ['sparse-checkout', 'set', '--no-cone', '/a.txt']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const branch = provider.fork(snapshot.snapshot_id);

    expect(readFileSync(join(branch.location, 'b.txt'), 'utf8')).toBe('untracked\n');
    expect(git(branch.location, ['ls-files', '-v', 'b.txt'])).toBe('H b.txt');
    expect(git(branch.location, ['config', '--bool', 'core.sparseCheckout'])).toBe('false');
    // An ordinary staging command in the fork must include the materialized file.
    writeFileSync(join(branch.location, 'b.txt'), 'edited in the fork\n');
    git(branch.location, ['add', '-A']);
    expect(git(branch.location, ['diff', '--cached', '--name-only'])).toContain('b.txt');
    // Enabling per-worktree config must not make the parent worktree unusable.
    expect(git(repo, ['rev-parse', '--show-toplevel'])).toBe(repo);
    provider.destroy(branch.branch_isolation_id);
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

  it('keeps a bare main repository bare when migration runs from a linked worktree', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-bare-')));
    try {
      const bare = join(base, 'bare.git');
      git(base, ['init', '-q', '--bare', bare]);
      const seed = join(base, 'seed');
      mkdirSync(seed, { recursive: true });
      initRepo(seed);
      git(seed, ['remote', 'add', 'origin', bare]);
      git(seed, ['push', '-q', 'origin', 'HEAD:main']);
      const worktree = join(base, 'wt');
      git(bare, ['worktree', 'add', '-q', '--detach', worktree, 'main']);
      // Legacy sparse configuration: the sparse file is in place but extensions.worktreeConfig is still unset.
      const gitDir = git(worktree, ['rev-parse', '--git-dir']);
      mkdirSync(join(gitDir, 'info'), { recursive: true });
      writeFileSync(join(gitDir, 'info', 'sparse-checkout'), '/a.txt\n');
      git(worktree, ['config', 'core.sparseCheckout', 'true']);
      git(worktree, ['config', 'core.sparseCheckoutCone', 'false']);

      const provider = createLocalWorktreeProvider(worktree);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      // The shared core.bare belongs to the bare main repository, not to this linked worktree.
      expect(git(bare, ['rev-parse', '--is-bare-repository'])).toBe('true');
      expect(git(worktree, ['rev-parse', '--show-toplevel'])).toBe(worktree);
      provider.destroy(branch.branch_isolation_id);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('preserves an active per-worktree core.bare override during a sparse fork', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-bare-')));
    try {
      const bare = join(base, 'bare.git');
      git(base, ['init', '-q', '--bare', bare]);
      const seed = join(base, 'seed');
      mkdirSync(seed, { recursive: true });
      initRepo(seed);
      git(seed, ['remote', 'add', 'origin', bare]);
      git(seed, ['push', '-q', 'origin', 'HEAD:main']);
      const worktree = join(base, 'wt');
      git(bare, ['worktree', 'add', '-q', '--detach', worktree, 'main']);
      const gitDir = git(worktree, ['rev-parse', '--git-dir']);
      mkdirSync(join(gitDir, 'info'), { recursive: true });
      writeFileSync(join(gitDir, 'info', 'sparse-checkout'), '/a.txt\n');
      git(worktree, ['config', 'core.sparseCheckout', 'true']);
      git(worktree, ['config', 'core.sparseCheckoutCone', 'false']);
      // The extension is already active and the main worktree has an override that differs from the shared value.
      git(bare, ['config', 'extensions.worktreeConfig', 'true']);
      git(bare, ['config', '--local', 'core.bare', 'false']);
      git(bare, ['config', '--worktree', 'core.bare', 'true']);

      const provider = createLocalWorktreeProvider(worktree);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(git(bare, ['rev-parse', '--is-bare-repository'])).toBe('true');
      provider.destroy(branch.branch_isolation_id);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('keeps an out-of-cone file that is also assume-unchanged', () => {
    mkdirSync(join(repo, 'omit'));
    writeFileSync(join(repo, 'omit', 'o.txt'), 'omitted\n');
    git(repo, ['add', 'omit/o.txt']);
    git(repo, ['commit', '-q', '-m', 'add omit']);
    git(repo, ['sparse-checkout', 'set', '--no-cone', '/a.txt']);
    git(repo, ['update-index', '--assume-unchanged', 'omit/o.txt']);

    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const paths = git(repo, ['ls-tree', '-r', '--name-only', snapshot.rootfs_digest]).split('\n').sort();
    expect(paths).toEqual(['a.txt', 'b.txt', 'omit/o.txt']);
  });

  it('rejects a dirty submodule that staging re-adds after git rm --cached', () => {
    const subSource = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-sub-')));
    try {
      git(subSource, ['init', '-q']);
      git(subSource, ['config', 'user.email', 'owner@example.invalid']);
      git(subSource, ['config', 'user.name', 'owner']);
      writeFileSync(join(subSource, 's.txt'), 'sub\n');
      git(subSource, ['add', 's.txt']);
      git(subSource, ['commit', '-q', '-m', 'init']);
      git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'mod']);
      git(repo, ['commit', '-q', '-m', 'add submodule']);
      git(repo, ['rm', '--cached', 'mod']);
      writeFileSync(join(repo, 'mod', 's.txt'), 'edited\n');
      const provider = createLocalWorktreeProvider(repo);

      // The real index no longer names the submodule, so only the captured tree preflight can catch this.
      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('dirty_submodule');
      expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
    } finally {
      rmSync(subSource, { recursive: true, force: true });
    }
  });

  it('rolls back a failed worktree-config migration', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-bare-')));
    try {
      const bare = join(base, 'bare.git');
      git(base, ['init', '-q', '--bare', bare]);
      const seed = join(base, 'seed');
      mkdirSync(seed, { recursive: true });
      initRepo(seed);
      git(seed, ['remote', 'add', 'origin', bare]);
      git(seed, ['push', '-q', 'origin', 'HEAD:main']);
      const worktree = join(base, 'wt');
      git(bare, ['worktree', 'add', '-q', '--detach', worktree, 'main']);
      const gitDir = git(worktree, ['rev-parse', '--git-dir']);
      mkdirSync(join(gitDir, 'info'), { recursive: true });
      writeFileSync(join(gitDir, 'info', 'sparse-checkout'), '/a.txt\n');
      git(worktree, ['config', 'core.sparseCheckout', 'true']);
      git(worktree, ['config', 'core.sparseCheckoutCone', 'false']);
      const provider = createLocalWorktreeProvider(worktree);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      // Two shared values make the unset fail after the first worktree write, so the rollback loop runs.
      git(bare, ['config', '--local', '--add', 'core.bare', 'true']);
      git(bare, ['config', '--local', '--add', 'core.bare', 'true']);

      expect(() => provider.fork(snapshot.snapshot_id)).toThrow();

      // The failed migration must leave the shared core.bare, the worktree copy and the extension as they were.
      expect(git(worktree, ['config', '--local', '--get', 'core.bare'])).toBe('true');
      const worktreeConfig = join(bare, 'config.worktree');
      expect(existsSync(worktreeConfig) ? readFileSync(worktreeConfig, 'utf8') : '').not.toContain('bare = true');
      let extension: string | undefined;
      try {
        extension = git(worktree, ['config', '--local', '--get', 'extensions.worktreeConfig']);
      } catch {
        extension = undefined;
      }
      expect(extension).toBeUndefined();
      expect(git(worktree, ['rev-parse', '--show-toplevel'])).toBe(worktree);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('rejects a dirty submodule after it was renamed', () => {
    const subSource = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-sub-')));
    try {
      git(subSource, ['init', '-q']);
      git(subSource, ['config', 'user.email', 'owner@example.invalid']);
      git(subSource, ['config', 'user.name', 'owner']);
      writeFileSync(join(subSource, 's.txt'), 'sub\n');
      git(subSource, ['add', 's.txt']);
      git(subSource, ['commit', '-q', '-m', 'init']);
      git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'mod']);
      git(repo, ['commit', '-q', '-m', 'add submodule']);
      git(repo, ['mv', 'mod', 'renamed']);
      writeFileSync(join(repo, 'renamed', 's.txt'), 'edited\n');
      const provider = createLocalWorktreeProvider(repo);

      // The rename record must not hide the dirty submodule content.
      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('dirty_submodule');
    } finally {
      rmSync(subSource, { recursive: true, force: true });
    }
  });

  it('rejects a clone nested beneath an untracked directory', () => {
    const nested = join(repo, 'container', 'clone');
    git(repo, ['init', '-q', nested]);
    git(nested, ['config', 'user.email', 'owner@example.invalid']);
    git(nested, ['config', 'user.name', 'owner']);
    writeFileSync(join(nested, 'n.txt'), 'nested\n');
    git(nested, ['add', 'n.txt']);
    git(nested, ['commit', '-q', '-m', 'init']);
    const provider = createLocalWorktreeProvider(repo);

    expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('embedded_repository');
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
  });

  it('rejects an untracked embedded Git repository', () => {
    const nested = join(repo, 'nested');
    git(repo, ['init', '-q', nested]);
    git(nested, ['config', 'user.email', 'owner@example.invalid']);
    git(nested, ['config', 'user.name', 'owner']);
    writeFileSync(join(nested, 'n.txt'), 'nested\n');
    git(nested, ['add', 'n.txt']);
    git(nested, ['commit', '-q', '-m', 'init']);
    const provider = createLocalWorktreeProvider(repo);

    expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('embedded_repository');
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
  });

  it('keeps sandbox snapshots out of the checkpoint CLI namespace', () => {
    const provider = createLocalWorktreeProvider(repo);
    provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(listCheckpoints(repo)).toEqual([]);
  });

  it('snapshots after ordinary staging recorded a managed checkout as a gitlink', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    // With `.omc` unignored, an ordinary `git add -A` records the managed checkout as an unmapped gitlink.
    git(repo, ['add', '-A']);

    expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
  });

  it('snapshots again while an unignored managed checkout exists', () => {
    // Tracking a file in the sandboxes directory makes the checkout itself a separate untracked entry in status.
    mkdirSync(join(repo, '.omc', 'sandboxes'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'sandboxes', '.gitkeep'), '');
    git(repo, ['add', '.omc/sandboxes/.gitkeep']);
    git(repo, ['commit', '-q', '-m', 'track sandbox dir']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);

    // The managed checkout is an untracked embedded repository, but the provider owns and excludes it.
    expect(provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }).snapshot_id).toMatch(/^[0-9a-f]{12}$/);
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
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

  it('finds a nested registry in the branch project .omc even when OMC_STATE_DIR is set', () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-central-')));
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      const nestedDir = join(branch.location, '.omc', 'state', 'sandbox');
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(join(nestedDir, 'registry-nested.json'), JSON.stringify({ snapshots: { abc: { holders: ['parent'] } }, branches: {} }));

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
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

  it.skipIf(process.platform === 'win32')('destroys a hand-deleted branch under a symlinked state directory', () => {
    const physical = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-state-')));
    rmSync(join(repo, '.omc'), { recursive: true, force: true });
    symlinkSync(physical, join(repo, '.omc'), 'dir');
    try {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      rmSync(branch.location, { recursive: true, force: true });

      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      expect(provider.list().branches).toEqual([]);
    } finally {
      rmSync(physical, { recursive: true, force: true });
    }
  });

  it('does not prune another missing linked worktree when destroying a sandbox', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const otherParent = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-other-')));
    const other = join(otherParent, 'wt');
    git(repo, ['worktree', 'add', '--detach', other, 'HEAD']);
    rmSync(branch.location, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });

    try {
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      const worktrees = git(repo, ['worktree', 'list', '--porcelain']);
      expect(worktrees).not.toContain(branch.location);
      // Only the sandbox registration is removed: a repository-wide prune would drop this one as well.
      expect(worktrees).toContain(`worktree ${other}`);
    } finally {
      git(repo, ['worktree', 'prune']);
      rmSync(otherParent, { recursive: true, force: true });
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

  it.skipIf(process.platform === 'win32')('refuses to destroy a branch whose sandbox path is a symlink to an outside worktree', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const outsideParent = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-escape-')));
    const outside = join(outsideParent, 'checkout');
    git(repo, ['worktree', 'add', '--detach', outside, 'HEAD']);
    const link = join(repo, '.omc', 'sandboxes', 'escape');
    symlinkSync(outside, link, 'dir');
    const registryPath = registryPathFor(repo);
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, { location: string }> };
    registry.branches[branch.branch_isolation_id]!.location = link;
    writeFileSync(registryPath, JSON.stringify(registry));

    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
      expect(existsSync(join(outside, 'a.txt'))).toBe(true);
    } finally {
      rmSync(link, { force: true });
      git(repo, ['worktree', 'remove', '--force', outside]);
      rmSync(outsideParent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('removes the worktree a failing checkout hook left behind', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('git_failed');

    const worktrees = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '));
    expect(worktrees).toHaveLength(1);
    expect(provider.list().branches).toEqual([]);
    const sandboxDir = join(repo, '.omc', 'sandboxes');
    expect(existsSync(sandboxDir) ? readdirSync(sandboxDir) : []).toEqual([]);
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

  it('keeps a branch retryable when deleting its shadow ref fails', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    // The branch alone holds the snapshot, so destroying it is the last holder and deletes the ref.
    provider.release(snapshot.snapshot_id);
    const registry = JSON.parse(readFileSync(registryPathFor(repo), 'utf8')) as { snapshots: Record<string, unknown> };
    const nativeRef = Object.keys(registry.snapshots)[0]!;
    // A stale lock makes the ref deletion fail after the worktree is gone.
    const lock = join(repo, '.git', 'refs', 'omc', 'sandbox-checkpoints', `${nativeRef}.lock`);
    writeFileSync(lock, '', 'utf8');

    try {
      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('git_failed');
      expect(provider.list().branches.map((item) => item.branch_isolation_id)).toEqual([branch.branch_isolation_id]);
      expect(existsSync(branch.location)).toBe(false);
    } finally {
      rmSync(lock, { force: true });
    }

    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    expect(provider.list().branches).toEqual([]);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
  });

  it('keeps the snapshot ref of another linked worktree when one worktree releases the same tree', () => {
    const linkedParent = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-linked-')));
    const linked = join(linkedParent, 'wt');
    try {
      git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
      writeFileSync(join(linked, 'b.txt'), 'untracked\n');
      const providerA = createLocalWorktreeProvider(repo);
      const providerB = createLocalWorktreeProvider(linked);
      const [first, second] = withFixedCommitClock(() => [
        providerA.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }),
        providerB.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }),
      ]);
      expect(second.rootfs_digest).toBe(first.rootfs_digest);
      // Linked worktrees share refs/omc/checkpoints: without a worktree-specific commit, one release would drop
      // the ref the other registry still holds.
      expect(second.snapshot_id).not.toBe(first.snapshot_id);

      providerA.release(first.snapshot_id);
      git(repo, ['gc', '--prune=now', '--quiet']);

      const branch = providerB.fork(second.snapshot_id);
      expect(readFileSync(join(branch.location, 'b.txt'), 'utf8')).toBe('untracked\n');
      providerB.destroy(branch.branch_isolation_id);
      providerB.release(second.snapshot_id);
    } finally {
      rmSync(linkedParent, { recursive: true, force: true });
      git(repo, ['worktree', 'prune']);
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
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).not.toBe('');

    provider.destroy(second.branch_isolation_id);
    provider.release(snapshot.snapshot_id);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('snapshot_not_found');
    expect(() => provider.release(snapshot.snapshot_id)).not.toThrow();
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

  it('removes the new shadow ref when the snapshot registry cannot be saved', () => {
    const provider = createLocalWorktreeProvider(repo);
    // A directory where the temporary registry file goes makes the save fail after the checkpoint ref exists.
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(blocker, { recursive: true });
    try {
      expect(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' })).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
    expect(provider.list()).toEqual({ snapshots: [], branches: [] });
  });

  it('restores the shadow ref when the registry cannot be saved after release', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(blocker, { recursive: true });
    try {
      expect(() => provider.release(snapshot.snapshot_id)).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    // The record is still on disk, so the ref must still exist for its next use.
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toContain(snapshot.snapshot_id);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toContain(snapshot.snapshot_id);

    expect(provider.release(snapshot.snapshot_id)).toBe(true);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
  });

  it('restores the shadow ref when the registry cannot be saved after destroy', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    provider.release(snapshot.snapshot_id);
    const blocker = `${registryPathFor(repo)}.${process.pid}.tmp`;
    mkdirSync(blocker, { recursive: true });
    try {
      expect(() => provider.destroy(branch.branch_isolation_id)).toThrow();
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }

    expect(existsSync(branch.location)).toBe(false);
    expect(provider.list().branches.map((item) => item.branch_isolation_id)).toContain(branch.branch_isolation_id);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toContain(snapshot.snapshot_id);

    // The worktree is already gone, so the retry must clean up through the branch record alone.
    expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
    expect(git(repo, ['for-each-ref', 'refs/omc/sandbox-checkpoints/'])).toBe('');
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
