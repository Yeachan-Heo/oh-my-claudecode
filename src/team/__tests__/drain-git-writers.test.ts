import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { createDrainGit, DrainTimeout } from '../drain-git.js';

describe('Team drain Git helper writers', () => {
  const { setup, cleanup, start, drain, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it.skipIf(process.platform !== 'linux').each([
    { checkout: 'primary', replacement: false },
    { checkout: 'primary', replacement: true },
    { checkout: 'linked', replacement: false },
    { checkout: 'linked', replacement: true },
  ])('reclaims only the nested add index lock ($checkout, replacement: $replacement)', async ({ checkout, replacement }) => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'add-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const target = checkout === 'primary' ? repoRoot : join(repoRoot, '..', 'add-linked');
    if (checkout === 'linked') git(repoRoot, 'worktree', 'add', '--detach', target, leaderBranch);
    const lock = join(git(target, 'rev-parse', '--absolute-git-dir'), 'index.lock');
    vi.stubEnv('TARGET_CHECKOUT', target);
    writeFileSync(join(target, '.gitattributes'), 'incoming.bin filter=block\n');
    writeFileSync(join(target, 'incoming.bin'), 'incoming\n');
    git(repoRoot, 'config', 'filter.block.clean', 'touch ready; kill -STOP "$PPID"; sleep 60');
    installGitHook('post-index-change', [
      'unset $(git rev-parse --local-env-vars)',
      'exec git -C "$TARGET_CHECKOUT" add --all',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2500, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(join(target, 'ready'))).toBe(true);
      expect(existsSync(lock)).toBe(true);
      if (replacement) {
        renameSync(lock, lock + '.old');
        writeFileSync(lock, 'another writer');
      }
    } finally {
      await runner.dispose();
    }
    if (replacement) expect(readFileSync(lock, 'utf8')).toBe('another writer');
    else git(target, '-c', 'core.hooksPath=/dev/null', '-c', 'filter.block.clean=cat', 'add', 'incoming.bin');
  }, 10000);

  it.skipIf(process.platform !== 'linux')('releases a ref owned by an upload-pack helper during fetch', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'transport-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    git(repoRoot, 'remote', 'add', 'origin', repoRoot);
    git(repoRoot, 'config', 'remote.origin.uploadpack', 'git update-ref refs/heads/bookkeeping HEAD && git upload-pack');
    const transaction = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/bookkeeping$" || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2500, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      await expect(runner.git(merger, 'fetch', 'origin', leaderBranch)).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(transaction + '.ready')).toBe(true);
    git(repoRoot, '-c', 'core.hooksPath=/dev/null', 'update-ref', 'refs/heads/bookkeeping', 'HEAD');
  });

  it.skipIf(process.platform !== 'linux').each(['inherited', 'hook-local', 'common-dir'])('tracks Git children of external subcommands (%s)', async mode => {
    config.drainTimeoutMs = 2000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const command = installGitHook('git-bookkeeping', [
      '[ -f "$GIT_EXEC_PATH/git-sh-setup" ] || exit 1',
      mode === 'common-dir'
        ? 'exec git --git-dir="$(git rev-parse --git-common-dir)" update-ref refs/heads/bookkeeping HEAD'
        : 'exec git update-ref refs/heads/bookkeeping HEAD',
    ].join('\n'));
    if (mode !== 'hook-local') vi.stubEnv('PATH', `${dirname(command)}:${process.env.PATH}`);
    installGitHook('pre-merge-commit', mode === 'hook-local'
      ? 'PATH="${0%/*}:$PATH" git bookkeeping || exit 1'
      : 'git bookkeeping || exit 1');
    const transaction = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/bookkeeping$" || exit 0',
      '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef . ] || exit 1',
      'trap \'[ /proc/$PPID/cwd -ef . ] && kill -CONT "$PPID"\' EXIT',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
    ].join('\n'));
    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    expect(existsSync(transaction + '.ready')).toBe(true);
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(config.repoRoot, 'update-ref', 'refs/heads/bookkeeping', 'HEAD');
  }, 10000);

  it.skipIf(process.platform !== 'linux')('rejects a batch when pinning consumes the remaining budget', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'budget-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const now = Date.now;
    const deadline = now() + 5000;
    const runner = createDrainGit(deadline, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      const scratch = join(dir, JSON.parse(readFileSync(join(dir, 'index.lock'), 'utf8')).name);
      const pins = join(scratch, 'refs/heads/budget');
      const hook = installGitHook('post-index-change', 'git update-ref --stdin < "$0.batch"');
      writeFileSync(hook + '.batch', Array.from({ length: 50 }, (_, i) => `create refs/heads/budget/${i} HEAD\n`).join(''));
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => existsSync(pins) ? deadline - 10 : now());
      try {
        await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
        expect(readdirSync(pins)).toHaveLength(1);
      } finally {
        clock.mockRestore();
      }
    } finally {
      await runner.dispose();
    }
    expect(git(repoRoot, 'for-each-ref', 'refs/heads/budget')).toBe('');
    git(repoRoot, 'update-ref', 'refs/heads/budget/49', 'HEAD');
  });

  it.skipIf(process.platform !== 'linux').each(['smudge', 'clean'])('releases a main-repository ref owned by a %s filter', async (filter) => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'filter-merger');
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/bookkeeping';
    const lock = join(common, ref + '.lock');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const sha = await fixture.commitFile('worker-1', 'z.bin', 'last\n');
    writeFileSync(join(merger, '.gitattributes'), 'z.bin filter=probe\n');
    vi.stubEnv('MAIN_GIT_DIR', common);
    if (filter === 'clean') git(merger, 'config', 'filter.probe.smudge', 'cat');
    git(merger, 'config', `filter.probe.${filter}`,
      'git --git-dir="$MAIN_GIT_DIR" update-ref refs/heads/bookkeeping HEAD && cat');
    git(merger, 'config', 'filter.probe.required', 'true');
    const transaction = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/bookkeeping$" || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2500, merger, `refs/heads/${leaderBranch}`);
    try {
      if (filter === 'clean') {
        await runner.git(merger, 'reset', '--hard', sha);
        // Force a racy-stat rehash without changing the tracked content.
        const dir = git(merger, 'rev-parse', '--absolute-git-dir');
        const scratch = readdirSync(dir).find(name => name.startsWith('omc-drain-'))!;
        utimesSync(join(dir, scratch, 'index'), 1, 1);
        await expect(runner.git(merger, 'diff-files', '--quiet', '--ignore-submodules=all', '--')).rejects.toBeInstanceOf(DrainTimeout);
      } else {
        await runner.git(merger, 'read-tree', 'HEAD');
        await expect(runner.git(merger, 'reset', '--hard', sha)).rejects.toBeInstanceOf(DrainTimeout);
      }
    } finally {
      await runner.dispose();
    }
    expect(existsSync(transaction + '.ready')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(repoRoot, `--git-dir=${common}`, 'update-ref', ref, 'HEAD');
    expect(git(repoRoot, 'rev-parse', ref)).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
    expect(existsSync(lock)).toBe(false);
  }, 10000);
});
