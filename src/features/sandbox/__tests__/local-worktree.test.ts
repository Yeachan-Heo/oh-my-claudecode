import { execFileSync, spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveOmcPath } from '../../../lib/worktree-paths.js';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, localWorktreeRegistryPath } from '../local-worktree.js';
import { SandboxError } from '../spi.js';

const PROVIDER_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'local-worktree.ts')).href;
// One process: wait until START_AT, then take TRIALS snapshots, each after writing one new untracked file.
const SNAPSHOT_CHILD = `
const { join } = await import('path');
const { writeFileSync } = await import('fs');
const { createLocalWorktreeProvider, LOCAL_WORKTREE_HANDLE } = await import(process.env.PROVIDER_URL);
await new Promise((resolve) => setTimeout(resolve, Number(process.env.START_AT) - Date.now()));
const provider = createLocalWorktreeProvider(process.env.REPO);
for (let trial = 0; trial < Number(process.env.TRIALS); trial += 1) {
  writeFileSync(join(process.env.REPO, process.env.TAG + '-' + trial + '.txt'), String(trial));
  provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
}
`;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const SNAPSHOT_ONCE_CHILD = `
const { createLocalWorktreeProvider, LOCAL_WORKTREE_HANDLE } = await import(process.env.PROVIDER_URL);
createLocalWorktreeProvider(process.env.REPO).snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
`;

function snapshotChild(script: string, env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited with ${code}: ${stderr}`));
    });
  });
}

function snapshotInChild(env: Record<string, string>): Promise<void> {
  return snapshotChild(SNAPSHOT_CHILD, env);
}

function snapshotOnceInChild(env: Record<string, string>): Promise<void> {
  return snapshotChild(SNAPSHOT_ONCE_CHILD, env);
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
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
    vi.unstubAllEnvs();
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

    provider.destroy(branch.branch_isolation_id);

    expect(existsSync(branch.location)).toBe(false);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(branch.location);
    expect(() => provider.destroy(branch.branch_isolation_id)).not.toThrow();
  });

  it('refuses to destroy a branch whose registry location is outside the sandboxes directory', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const outside = join(mkdtempSync(join(tmpdir(), 'omc-sandbox-outside-')), 'checkout');
    git(repo, ['worktree', 'add', '--detach', outside, 'HEAD']);
    const registryPath = localWorktreeRegistryPath(repo);
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, { location: string }> };
    registry.branches[branch.branch_isolation_id]!.location = outside;
    writeFileSync(registryPath, JSON.stringify(registry));

    expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
    expect(existsSync(join(outside, 'a.txt'))).toBe(true);
    rmSync(join(outside, '..'), { recursive: true, force: true });
  });

  it.runIf(process.platform !== 'win32')('refuses to destroy a branch whose sandbox path resolves through a symlink outside', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(snapshot.snapshot_id);
    const outsideParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-symlink-outside-'));
    const outside = join(outsideParent, 'checkout');
    try {
      git(repo, ['worktree', 'add', '--detach', outside, 'HEAD']);
      writeFileSync(join(outside, 'uncommitted.txt'), 'keep\n');
      const link = join(resolveOmcPath('sandboxes', repo), 'escape');
      symlinkSync(outsideParent, link, 'dir');
      const registryPath = localWorktreeRegistryPath(repo);
      const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, { location: string }> };
      registry.branches[branch.branch_isolation_id]!.location = join(link, 'checkout');
      writeFileSync(registryPath, JSON.stringify(registry));

      expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
      expect(readFileSync(join(outside, 'uncommitted.txt'), 'utf8')).toBe('keep\n');
    } finally {
      rmSync(outsideParent, { recursive: true, force: true });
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

  it('keeps every snapshot when two processes snapshot the same repository at once', async () => {
    writeFileSync(join(repo, '.gitignore'), '.omc/\n');
    const trials = 15;
    const startAt = String(Date.now() + 1_500);
    await Promise.all(
      ['left', 'right'].map((tag) =>
        snapshotInChild({ PROVIDER_URL, REPO: repo, TAG: tag, TRIALS: String(trials), START_AT: startAt }),
      ),
    );

    const registry = JSON.parse(readFileSync(localWorktreeRegistryPath(repo), 'utf8')) as {
      snapshots: Record<string, unknown>;
    };
    // Two snapshots of the same tree in the same second are one commit, so one entry. Every checkpoint ref must
    // have its registry entry, and each process alone makes at least `trials` distinct trees.
    const refs = git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/omc/checkpoints/']).split('\n');
    expect(Object.keys(registry.snapshots).sort()).toEqual([...refs].sort());
    expect(refs.length).toBeGreaterThanOrEqual(trials);
  }, 120_000);

  it('keeps a branch hold when the same tree is snapshotted again', () => {
    writeFileSync(join(repo, '.gitignore'), '.omc/\n');
    // Fixed commit dates make two snapshots of the unchanged tree one commit, so they share one registry entry.
    vi.stubEnv('GIT_AUTHOR_DATE', '1767225600 +0000');
    vi.stubEnv('GIT_COMMITTER_DATE', '1767225600 +0000');
    const provider = createLocalWorktreeProvider(repo);
    const first = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const branch = provider.fork(first.snapshot_id);

    const again = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    expect(again.snapshot_id).toBe(first.snapshot_id);
    provider.release(first.snapshot_id);

    expect(provider.list().snapshots.map((snapshot) => snapshot.snapshot_id)).toEqual([first.snapshot_id]);
    provider.destroy(branch.branch_isolation_id);
    expect(provider.list().snapshots).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('keeps the checkpoint ref when a snapshot overlaps a release', async () => {
    writeFileSync(join(repo, '.gitignore'), '.omc/\n');
    vi.stubEnv('GIT_AUTHOR_DATE', '1767225600 +0000');
    vi.stubEnv('GIT_COMMITTER_DATE', '1767225600 +0000');
    const provider = createLocalWorktreeProvider(repo);
    const first = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    const wrapperDir = mkdtempSync(join(tmpdir(), 'omc-sandbox-git-'));
    try {
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const marker = join(wrapperDir, 'after-ref');
      const wrapper = join(wrapperDir, 'git');
      writeFileSync(
        wrapper,
        `#!/bin/sh\n"${realGit}" "$@"\nstatus=$?\nif [ "$status" -eq 0 ] && [ "$1" = "update-ref" ] && [ "$2" != "-d" ]; then\n  : > "$OMC_TEST_AFTER_CHECKPOINT_REF"\n  sleep 1\nfi\nexit $status\n`,
      );
      chmodSync(wrapper, 0o755);
      const child = snapshotOnceInChild({
        PROVIDER_URL,
        REPO: repo,
        PATH: `${wrapperDir}:${process.env.PATH ?? ''}`,
        OMC_TEST_AFTER_CHECKPOINT_REF: marker,
      });
      for (let attempt = 0; attempt < 500 && !existsSync(marker); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(marker)).toBe(true);
      // The child has written the checkpoint ref but not yet entered the registry lock.
      provider.release(first.snapshot_id);
      await child;

      expect(provider.list().snapshots).toEqual([]);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    } finally {
      rmSync(wrapperDir, { recursive: true, force: true });
    }
  });

  it('shares checkpoint lifetime accounting across linked worktrees', () => {
    writeFileSync(join(repo, '.gitignore'), '.omc/\n');
    rmSync(join(repo, 'b.txt'), { force: true });
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore sandbox state']);
    const linkedParent = mkdtempSync(join(tmpdir(), 'omc-sandbox-linked-'));
    const linked = join(linkedParent, 'linked');
    try {
      git(repo, ['worktree', 'add', '--detach', linked, 'HEAD']);
      vi.stubEnv('GIT_AUTHOR_DATE', '1767225600 +0000');
      vi.stubEnv('GIT_COMMITTER_DATE', '1767225600 +0000');
      const primary = createLocalWorktreeProvider(repo);
      const secondary = createLocalWorktreeProvider(linked);
      expect(localWorktreeRegistryPath(linked)).toBe(localWorktreeRegistryPath(repo));

      const first = primary.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      const second = secondary.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
      expect(second.snapshot_id).toBe(first.snapshot_id);

      primary.release(first.snapshot_id);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).not.toBe('');
      const branch = secondary.fork(second.snapshot_id);
      expect(existsSync(join(branch.location, 'a.txt'))).toBe(true);
      primary.destroy(branch.branch_isolation_id);
      secondary.release(second.snapshot_id);
      expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    } finally {
      rmSync(linkedParent, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('bounds a hanging post-checkout hook and removes the partial worktree', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const hooks = join(repo, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    const pidFile = join(repo, 'hook.pid');
    const hook = join(hooks, 'post-checkout');
    writeFileSync(
      hook,
      `#!/bin/sh\ntrap '' TERM\necho $$ > ${JSON.stringify(pidFile)}\nwhile :; do sleep 60; done\n`,
    );
    chmodSync(hook, 0o755);
    vi.stubEnv('OMC_SANDBOX_GIT_TIMEOUT_MS', '300');

    const started = Date.now();
    expect(codeOf(() => provider.fork(snapshot.snapshot_id))).toBe('git_failed');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(pidFile)).toBe(true);
    const hookPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(() => process.kill(hookPid, 0)).toThrow();
    expect(provider.list().branches).toEqual([]);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('.omc/sandboxes/');
    const sandboxes = resolveOmcPath('sandboxes', repo);
    expect(existsSync(sandboxes) ? readdirSync(sandboxes) : []).toEqual([]);
    expect(git(repo, ['for-each-ref', 'refs/omc/checkpoints/'])).not.toBe('');
  });

  it('rolls back a created worktree when registry persistence fails', () => {
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const temporaryRegistry = `${localWorktreeRegistryPath(repo)}.${process.pid}.tmp`;
    mkdirSync(temporaryRegistry);
    try {
      expect(() => provider.fork(snapshot.snapshot_id)).toThrow();
      expect(provider.list().branches).toEqual([]);
      expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('.omc/sandboxes/');
      const sandboxes = resolveOmcPath('sandboxes', repo);
      expect(existsSync(sandboxes) ? readdirSync(sandboxes) : []).toEqual([]);
    } finally {
      rmSync(temporaryRegistry, { recursive: true, force: true });
    }
  });

  it('keeps sibling repositories in a shared workspace isolated', () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-workspace-')));
    // Centralized state keeps the shared root outside tmpdir, which is treated as a sensitive OMC location.
    vi.stubEnv('OMC_STATE_DIR', join(workspace, 'shared-state'));
    try {
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      const makeRepo = (name: string): string => {
        const dir = join(workspace, name);
        mkdirSync(dir);
        git(dir, ['init', '-q']);
        git(dir, ['config', 'user.email', 'owner@example.invalid']);
        git(dir, ['config', 'user.name', 'owner']);
        writeFileSync(join(dir, 'a.txt'), `${name}\n`);
        git(dir, ['add', 'a.txt']);
        git(dir, ['commit', '-q', '-m', 'init']);
        return dir;
      };
      const repoA = makeRepo('a');
      const repoB = makeRepo('b');
      // Both repositories resolve the same shared OMC root.
      expect(resolveOmcPath('state/sandbox/registry.json', repoA)).toBe(resolveOmcPath('state/sandbox/registry.json', repoB));

      const providerA = createLocalWorktreeProvider(repoA);
      const providerB = createLocalWorktreeProvider(repoB);
      const snapshot = providerA.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

      expect(providerB.list().snapshots).toEqual([]);
      expect(codeOf(() => providerB.fork(snapshot.snapshot_id))).toBe('snapshot_not_found');
      providerB.release(snapshot.snapshot_id);
      expect(providerA.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
      const branch = providerA.fork(snapshot.snapshot_id);
      expect(providerB.list().branches).toEqual([]);
      providerA.destroy(branch.branch_isolation_id);
      providerA.release(snapshot.snapshot_id);
      expect(git(repoA, ['for-each-ref', 'refs/omc/checkpoints/'])).toBe('');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
