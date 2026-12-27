import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryPathFor } from '../local-worktree.js';
import {
  codeOf,
  git,
  initRepo,
  withFileProtocol,
  withLocalSubmodule,
  withNestedUnpushedSubmodule,
  withUnpushedSubmodule,
} from './local-worktree-fixtures.js';
import { createCheckpoint } from '../../checkpoint/index.js';

/** The message of the error `fn` throws, or an empty string when it does not throw. */
function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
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
  it('refuses a snapshot of an embedded repository without a commit, and names its directory', () => {
    const embedded = join(repo, 'embedded');
    mkdirSync(embedded);
    git(embedded, ['init', '-q']);
    writeFileSync(join(embedded, 'nested.txt'), 'nested\n');
    const provider = createLocalWorktreeProvider(repo);

    expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('embedded_repository');
    expect(messageOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toContain(
      'nested repository embedded has no commit checked out',
    );
    expect(git(repo, ['for-each-ref', 'refs/omc/sandboxes/'])).toBe('');
  });
  it('forks the OMC state directory: a tracked file with its uncommitted change, and untracked files too', () => {
    mkdirSync(join(repo, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'skills', 'README.md'), 'committed\n');
    git(repo, ['add', '.omc/skills/README.md']);
    git(repo, ['commit', '-q', '-m', 'track the omc skills']);
    writeFileSync(join(repo, '.omc', 'skills', 'README.md'), 'uncommitted\n');
    mkdirSync(join(repo, '.omc', 'skills', 'new'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'skills', 'new', 'SKILL.md'), 'new skill\n');
    writeFileSync(join(repo, '.omc', 'untracked.txt'), 'untracked\n');
    const provider = createLocalWorktreeProvider(repo);

    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);

    expect(readFileSync(join(branch.location, '.omc', 'skills', 'README.md'), 'utf8')).toBe('uncommitted\n');
    expect(readFileSync(join(branch.location, '.omc', 'skills', 'new', 'SKILL.md'), 'utf8')).toBe('new skill\n');
    expect(readFileSync(join(branch.location, '.omc', 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });
  it('leaves an embedded repository out of an automatic checkpoint, while the sandbox still refuses it', () => {
    const embedded = join(repo, 'embedded');
    mkdirSync(embedded);
    git(embedded, ['init', '-q']);
    git(embedded, ['config', 'user.email', 'owner@example.invalid']);
    git(embedded, ['config', 'user.name', 'owner']);
    writeFileSync(join(embedded, 'nested.txt'), 'nested\n');
    git(embedded, ['add', 'nested.txt']);
    git(embedded, ['commit', '-q', '-m', 'nested']);

    // The default skips nested repositories: an automatic checkpoint holds the rest of the worktree and no gitlink.
    const id = createCheckpoint(repo, 'auto t1 main: task');
    const files = git(repo, ['ls-tree', '-r', '--name-only', id]).split('\n');
    expect(files).toContain('b.txt');
    expect(files.some((file) => file.startsWith('embedded'))).toBe(false);

    const provider = createLocalWorktreeProvider(repo);
    expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('embedded_repository');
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
  it('refuses to destroy a branch whose submodule holds a snapshot after the parent deinitialized that submodule', () => {
    withLocalSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      createLocalWorktreeProvider(join(branch.location, 'modsub')).snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      git(repo, ['submodule', 'deinit', '-q', '-f', '--', 'modsub']);

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
    });
  });

  it('refuses to destroy a branch whose submodule holds a snapshot after the branch deinitialized that submodule', () => {
    withLocalSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      createLocalWorktreeProvider(join(branch.location, 'modsub')).snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      git(branch.location, ['submodule', 'deinit', '-q', '-f', '--', 'modsub']);

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
    });
  });

  it('refuses to destroy a branch that holds a snapshot taken inside one of its submodules', () => {
    withLocalSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      const module = join(branch.location, 'modsub');
      expect(existsSync(join(module, '.git'))).toBe(true);
      // The registry of the submodule's own provider lives in the submodule, not in the branch root.
      const inner = createLocalWorktreeProvider(module);
      const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');

      expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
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
  it('refuses to destroy a branch whose deinitialized submodule holds a snapshot under OMC_STATE_DIR', () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-central-')));
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      withLocalSubmodule(repo, () => {
        const provider = createLocalWorktreeProvider(repo);
        const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        const branch = provider.fork(snapshot.snapshot_id);
        const inner = createLocalWorktreeProvider(join(branch.location, 'modsub'));
        const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        // The deinit keeps the submodule's store under the branch's git directory, with the refs of the snapshot.
        git(branch.location, ['submodule', 'deinit', '-q', '-f', '--', 'modsub']);

        expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
        const refusal = messageOf(() => provider.destroy(branch.branch_isolation_id));
        expect(refusal).toContain(join('modules', 'modsub'));
        expect(refusal).toContain('git submodule update --init');

        git(branch.location, ['submodule', 'update', '--init', '--', 'modsub']);
        expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
        expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
      });
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
  it('refuses to destroy a branch whose submodule has its own workspace marker and holds a snapshot', () => {
    withLocalSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);
      const module = realpathSync(join(branch.location, 'modsub'));
      // The marker makes the submodule its own state root: its registry lives under its own `.omc`, not the branch's.
      writeFileSync(join(module, '.omc-workspace'), '{}');
      const inner = createLocalWorktreeProvider(module);
      const innerSnapshot = inner.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(existsSync(registryPathFor(module))).toBe(true);

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('branch_has_snapshots');
      expect(messageOf(() => provider.destroy(branch.branch_isolation_id))).toContain(dirname(registryPathFor(module)));

      expect(inner.release(innerSnapshot.snapshot_id)).toBe(true);
      expect(provider.destroy(branch.branch_isolation_id)).toBe(true);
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
  it('snapshots a deinitialized module by reading its retained store tree', () => {
    withNestedUnpushedSubmodule(repo, () => {
      git(repo, ['submodule', 'deinit', '-f', 'modsub']);
      const provider = createLocalWorktreeProvider(repo);

      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const branch = provider.fork(snapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'modsub', 'nested', 'local.txt'), 'utf8')).toBe('nested unpushed\n');
    });
  });
  it('refuses a snapshot when a nested module hides its changes behind an ignore policy', () => {
    withFileProtocol(() => {
      const temps: string[] = [];
      try {
        const makeRepo = (name: string): string => {
          const dir = realpathSync(mkdtempSync(join(tmpdir(), `omc-sandbox-${name}-`)));
          temps.push(dir);
          git(dir, ['init', '-q']);
          git(dir, ['config', 'user.email', 'owner@example.invalid']);
          git(dir, ['config', 'user.name', 'owner']);
          writeFileSync(join(dir, `${name}.txt`), `${name}\n`);
          git(dir, ['add', '.']);
          git(dir, ['commit', '-q', '-m', name]);
          return dir;
        };
        const inner = makeRepo('inner');
        const mid = makeRepo('mid');
        const outer = makeRepo('outer');
        git(mid, ['submodule', 'add', '-q', inner, 'inner']);
        git(mid, ['commit', '-q', '-m', 'add inner']);
        git(outer, ['submodule', 'add', '-q', mid, 'mid']);
        git(outer, ['commit', '-q', '-m', 'add mid']);
        git(repo, ['submodule', 'add', '-q', outer, 'outer']);
        git(repo, ['commit', '-q', '-m', 'add outer']);
        git(repo, ['submodule', 'update', '--init', '--recursive']);
        // The middle repository hides its inner module; outer status must not be the only check.
        git(join(repo, 'outer', 'mid'), ['config', 'submodule.inner.ignore', 'all']);
        writeFileSync(join(repo, 'outer', 'mid', 'inner', 'dirty.txt'), 'dirty\n');
        expect(git(join(repo, 'outer'), ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])).toBe('');

        const provider = createLocalWorktreeProvider(repo);

        expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('submodule_dirty');
      } finally {
        for (const dir of temps.reverse()) rmSync(dir, { recursive: true, force: true });
      }
    });
  });
  it('refuses module pins whose store escapes the repository when releasing', () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-other-repo-')));
    try {
      initRepo(other);
      withUnpushedSubmodule(other, () => {
        const otherProvider = createLocalWorktreeProvider(other);
        otherProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
        const foreignRef = git(join(other, 'modsub'), ['for-each-ref', '--format=%(refname)', 'refs/omc/sandbox/']);
        expect(foreignRef).not.toBe('');
        const commit = foreignRef.split('/').pop()!;
        const otherStore = join(other, '.git', 'modules', 'modsub');
        const provider = createLocalWorktreeProvider(repo);
        for (const store of [relative(join(repo, '.git'), otherStore), otherStore]) {
          writeFileSync(join(repo, 'x.txt'), `${store}\n`);
          const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
          const path = registryPathFor(repo);
          const registry = JSON.parse(readFileSync(path, 'utf8')) as {
            snapshots: Record<string, { descriptor: { snapshot_id: string }; module_pins: Array<{ store: string; commit: string }> }>;
          };
          const record = Object.values(registry.snapshots).find(
            (entry) => entry.descriptor.snapshot_id === snapshot.snapshot_id,
          );
          expect(record).toBeDefined();
          record!.module_pins = [{ store, commit }];
          writeFileSync(path, JSON.stringify(registry));

          expect(provider.release(snapshot.snapshot_id)).toBe(true);
          expect(git(join(other, 'modsub'), ['for-each-ref', '--format=%(refname)', 'refs/omc/sandbox/'])).toBe(foreignRef);
        }
      });
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
  it('retries a module-pin deletion that a stale ref lock blocked', () => {
    withUnpushedSubmodule(repo, () => {
      const provider = createLocalWorktreeProvider(repo);
      const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const module = join(repo, 'modsub');
      const [ref] = git(module, ['for-each-ref', '--format=%(refname)', 'refs/omc/sandbox/']).split('\n');
      expect(ref).toBeTruthy();
      const lockPath = resolve(module, git(module, ['rev-parse', '--git-path', `${ref}.lock`]));
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, '');

      try {
        expect(provider.release(snapshot.snapshot_id)).toBe(true);
        // The snapshot record is gone, but the module pin stays queued until its ref can be deleted.
        expect(git(module, ['for-each-ref', 'refs/omc/sandbox/'])).not.toBe('');
        expect(JSON.parse(readFileSync(registryPathFor(repo), 'utf8')).pending_module_pin_removals).toHaveLength(1);
        rmSync(lockPath, { force: true });
        expect(provider.release(snapshot.snapshot_id)).toBe(false);
        expect(git(module, ['for-each-ref', 'refs/omc/sandbox/'])).toBe('');
        expect(JSON.parse(readFileSync(registryPathFor(repo), 'utf8')).pending_module_pin_removals).toEqual([]);
      } finally {
        rmSync(lockPath, { force: true });
      }
    });
  });
  it('refuses a snapshot when a submodule edit is marked assume-unchanged', () => {
    withLocalSubmodule(repo, () => {
      writeFileSync(join(repo, 'modsub', 's.txt'), 'edited\n');
      git(join(repo, 'modsub'), ['update-index', '--assume-unchanged', 's.txt']);
      expect(git(join(repo, 'modsub'), ['status', '--porcelain', '--ignore-submodules=none'])).toBe('');
      const provider = createLocalWorktreeProvider(repo);

      expect(codeOf(() => provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' }))).toBe('submodule_dirty');
    });
  });
  it('keeps a submodule registry pin when the superproject snapshot is released', () => {
    withNestedUnpushedSubmodule(repo, () => {
      const superProvider = createLocalWorktreeProvider(repo);
      const subProvider = createLocalWorktreeProvider(join(repo, 'modsub'));
      const superSnapshot = superProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const subSnapshot = subProvider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const nested = join(repo, 'modsub', 'nested');
      const refs = () =>
        git(nested, ['for-each-ref', '--format=%(refname)', 'refs/omc/sandbox/'])
          .split('\n')
          .filter(Boolean);
      expect(refs()).toHaveLength(2);

      expect(superProvider.release(superSnapshot.snapshot_id)).toBe(true);
      expect(refs()).toHaveLength(1);

      git(nested, ['reset', '--hard', 'HEAD~1']);
      git(nested, ['reflog', 'expire', '--expire=now', '--all']);
      git(nested, ['gc', '--prune=now']);
      const branch = subProvider.fork(subSnapshot.snapshot_id);

      expect(readFileSync(join(branch.location, 'nested', 'local.txt'), 'utf8')).toBe('nested unpushed\n');
    });
  });
});
