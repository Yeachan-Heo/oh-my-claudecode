import { execFileSync, spawn } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveOmcPath } from '../../../lib/worktree-paths.js';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../local-worktree.js';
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

function snapshotInChild(env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', SNAPSHOT_CHILD], {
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
    const registryPath = resolveOmcPath('state/sandbox/registry.json', repo);
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { branches: Record<string, { location: string }> };
    registry.branches[branch.branch_isolation_id]!.location = outside;
    writeFileSync(registryPath, JSON.stringify(registry));

    expect(codeOf(() => provider.destroy(branch.branch_isolation_id))).toBe('unsafe_branch_location');
    expect(existsSync(join(outside, 'a.txt'))).toBe(true);
    rmSync(join(outside, '..'), { recursive: true, force: true });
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

    const registry = JSON.parse(readFileSync(resolveOmcPath('state/sandbox/registry.json', repo), 'utf8')) as {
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
});
