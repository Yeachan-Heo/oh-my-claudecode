import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture, hasExited } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { createDrainGit, DrainTimeout } from '../drain-git.js';
import { installDrainHooks } from '../drain-hook-proxy.js';

describe('Team drain Git helper writers', () => {
  const { setup, cleanup, start, drain, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it.skipIf(process.platform === 'win32')('passes absolute writer config to its validator', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const executable = git(config.repoRoot, '-c', 'alias.locate=!command -v git', 'locate');
    installGitHook('pre-merge-commit', `exec "${executable}" -c validation.expected=yes update-ref refs/heads/probe HEAD`);
    const validator = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/probe$" || exit 0',
      'exec git config --get validation.expected > "$0.value"',
    ].join('\n'));
    expect((await drain(handle)).unmerged).toEqual([]);
    expect(readFileSync(validator + '.value', 'utf8')).toBe('yes\n');
  });

  it.skipIf(process.platform === 'win32')('honors an absolute alias target worktree veto', async () => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const other = fixture.workers[0].worktreePath;
    const dir = git(other, 'rev-parse', '--absolute-git-dir');
    const executable = git(repoRoot, '-c', 'alias.locate=!command -v git', 'locate');
    installGitHook('pre-merge-commit', 'exec git record refs/heads/probe HEAD');
    git(repoRoot, 'config', 'extensions.worktreeConfig', 'true');
    git(repoRoot, 'config', 'alias.record', `!"${executable}" --git-dir="${dir}" --work-tree="${other}" update-ref`);
    git(other, 'config', '--worktree', 'core.hooksPath', dir);
    const validator = join(dir, 'reference-transaction');
    writeFileSync(validator, '#!/bin/sh\ntouch "$0.ran"\nexit 1\n', { mode: 0o755 });
    expect((await drain(handle)).unmerged).toHaveLength(1);
    expect(existsSync(validator + '.ran')).toBe(true);
    expect(git(repoRoot, 'for-each-ref', 'refs/heads/probe')).toBe('');
  });

  it.skipIf(process.platform !== 'linux').each(['absolute', 'function-alias', 'expiry', 'late-add'])('recovers locks from a blocked %s writer', async mode => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'blocked-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const ref = 'refs/heads/bookkeeping';
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const locks = mode === 'late-add' ? ['index.lock'] : [ref + '.lock'];
    vi.stubEnv('REAL_GIT', execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim());
    vi.stubEnv('TARGET_CHECKOUT', repoRoot);
    if (mode === 'expiry') {
      git(repoRoot, 'update-ref', ref, 'HEAD');
      const log = join(common, 'logs', ref);
      writeFileSync(log, readFileSync(log, 'utf8').repeat(20000));
      locks.push(`logs/${ref}.lock`);
      execFileSync('mkfifo', [join(repoRoot, 'output')]);
      installGitHook('post-index-change', [
        'sleep 60 <"$TARGET_CHECKOUT/output" &',
        `git reflog expire --verbose --expire=all ${ref} >"$TARGET_CHECKOUT/output" &`,
        'writer=$!',
        `while ! [ -f "$TARGET_CHECKOUT/.git/logs/${ref}.lock" ]; do sleep 0.01; done`,
        'kill -STOP "$writer"; wait',
      ].join('\n'));
    } else if (mode === 'absolute' || mode === 'function-alias') {
      installGitHook('reference-transaction', 'if [ "$1" = prepared ]; then kill -STOP "$PPID"; sleep 60; fi');
      if (mode === 'function-alias') {
        git(repoRoot, 'config', 'alias.record', '!f(){ "$REAL_GIT" update-ref "$@"; }; f');
      }
      const writer = mode === 'absolute' ? '"$REAL_GIT" update-ref' : 'git record';
      installGitHook('post-index-change', `exec ${writer} ${ref} HEAD`);
    } else {
      writeFileSync(join(repoRoot, '.gitattributes'), 'incoming.bin filter=block\n');
      writeFileSync(join(repoRoot, 'incoming.bin'), 'incoming\n');
      git(repoRoot, 'config', 'filter.block.clean', 'kill -STOP "$PPID"; sleep 60');
      installGitHook('post-index-change', [
        'unset $(git rev-parse --local-env-vars)',
        'exec >/dev/null 2>&1',
        `trap 'exec "$REAL_GIT" -C "$TARGET_CHECKOUT" add --all' TERM`,
        'sleep 60 & wait',
      ].join('\n'));
    }
    const runner = createDrainGit(Date.now() + 2000, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      for (const lock of locks) expect(existsSync(join(common, lock)), lock).toBe(true);
    } finally {
      await runner.dispose();
    }
    for (const lock of locks) expect(existsSync(join(common, lock)), lock).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('reclaims the index lock of a linked-checkout commit launched by a merge hook', async () => {
    config.drainTimeoutMs = 2500;
    const { repoRoot, leaderBranch } = config;
    const handle = await start();
    const worker = fixture.workers[0];
    const other = fixture.workers[1];
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'incoming.txt', 'incoming\n');
    const base = git(other.worktreePath, 'rev-parse', 'HEAD');
    const dir = git(other.worktreePath, 'rev-parse', '--absolute-git-dir');
    const index = readFileSync(join(dir, 'index'));
    const lock = join(dir, 'index.lock');
    const refLock = join(git(repoRoot, 'rev-parse', '--absolute-git-dir'), `refs/heads/${other.branch}.lock`);
    writeFileSync(join(other.worktreePath, 'README.md'), 'nested commit\n');
    vi.stubEnv('OTHER_WORKTREE', other.worktreePath);
    vi.stubEnv('OTHER_INDEX_LOCK', lock);
    vi.stubEnv('OTHER_REF_LOCK', refLock);
    installGitHook('pre-merge-commit', [
      'unset $(git rev-parse --local-env-vars)',
      'git -C "$OTHER_WORKTREE" commit --all -m "Nested commit" || exit 1',
    ].join('\n'));
    const transaction = installGitHook('reference-transaction', [
      `[ "$1" = prepared ] && grep -q " refs/heads/${other.branch}$" || exit 0`,
      '[ /proc/$PPID/cwd -ef "$OTHER_WORKTREE" ] || exit 1',
      '[ -f "$OTHER_INDEX_LOCK" ] && [ -f "$OTHER_REF_LOCK" ] || exit 1',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(existsSync(transaction + '.ready')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(refLock)).toBe(false);
    expect(existsSync(join(dir, 'HEAD.lock'))).toBe(false);
    expect(readFileSync(join(dir, 'index'))).toEqual(index);
    expect(readFileSync(join(other.worktreePath, 'README.md'), 'utf8')).toBe('nested commit\n');
    expect(git(other.worktreePath, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'rev-parse', leaderBranch)).toBe(base);

    installGitHook('reference-transaction', 'cat >/dev/null');
    git(other.worktreePath, 'commit', '--all', '-m', 'Retry nested commit');
    expect(git(other.worktreePath, 'show', 'HEAD:README.md')).toBe('nested commit');
    expect(git(other.worktreePath, 'rev-parse', 'HEAD^')).toBe(base);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(refLock)).toBe(false);
  }, 10000);

  it.skipIf(process.platform !== 'linux')('reclaims a shared ref lock from a paused worker status clean filter', async () => {
    config.drainTimeoutMs = 2500;
    const { repoRoot, leaderBranch } = config;
    const handle = await start();
    const worker = fixture.workers[0];
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'probe.bin', 'original\n');
    const base = git(repoRoot, 'rev-parse', leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(worker.worktreePath, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/status-bookkeeping';
    const lock = join(common, ref + '.lock');
    const paused = join(worker.worktreePath, '.hook-paused');
    writeFileSync(paused, '');
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'probe.bin filter=probe\n');
    // Keep the size unchanged and force a racy-stat rehash through the clean filter.
    writeFileSync(join(worker.worktreePath, 'probe.bin'), 'modified\n');
    utimesSync(join(dir, 'index'), 1, 1);
    vi.stubEnv('MAIN_GIT_DIR', common);
    vi.stubEnv('STATUS_REF_LOCK', lock);
    git(repoRoot, 'config', 'filter.probe.clean',
      `git --git-dir="$MAIN_GIT_DIR" update-ref ${ref} HEAD && cat`);
    git(repoRoot, 'config', 'filter.probe.required', 'true');
    const transaction = installGitHook('reference-transaction', [
      `[ "$1" = prepared ] && grep -q " ${ref}$" || exit 0`,
      '[ -f .hook-paused ] && [ -f "$STATUS_REF_LOCK" ] || exit 1',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(existsSync(transaction + '.ready')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(join(dir, 'index.lock'))).toBe(false);
    expect(existsSync(paused)).toBe(true);
    expect(readFileSync(join(worker.worktreePath, 'probe.bin'), 'utf8')).toBe('modified\n');
    expect(git(worker.worktreePath, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(repoRoot, 'rev-parse', leaderBranch)).toBe(base);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', ref)).toBe('');

    installGitHook('reference-transaction', 'cat >/dev/null');
    expect(git(worker.worktreePath, 'status', '--porcelain')).toContain('M probe.bin');
    expect(git(repoRoot, 'rev-parse', ref)).toBe(base);
    expect(existsSync(lock)).toBe(false);
  }, 10000);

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

  it.skipIf(process.platform === 'win32').each(['tag', 'update-ref'])(
    'checks writer identity before pinning an early packed-only transaction (%s)', writer => {
      const { repoRoot } = config;
      const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
      const scratch = join(common, 'scratch');
      mkdirSync(scratch);
      const ref = 'refs/tags/loose-tag';
      git(repoRoot, 'pack-refs', '--all');
      git(repoRoot, 'tag', 'loose-tag');
      const packed = join(common, 'packed-refs');
      writeFileSync(packed + '.lock', '');
      writeFileSync(packed + '.new', readFileSync(packed));
      // Replay Git 2.43's first prepared callback before the loose lock exists.
      installDrainHooks(common, join(common, 'hooks'), scratch, 'HEAD', join(common, 'HEAD.lock'));
      const proxy = readdirSync(scratch).find(name => name.startsWith('hooks-'))!;
      const zero = '0'.repeat(40);
      execFileSync(join(scratch, proxy, 'reference-transaction'), ['prepared'], {
        cwd: repoRoot, input: `${zero} ${zero} ${ref}\n`,
        env: { ...process.env, GIT_DIR: common, GIT_TRACE2_PARENT_NAME: writer, OMC_DRAIN_WRITER: writer },
      });
      for (const suffix of ['.lock', '.new']) {
        const pin = join(scratch, 'packed-refs' + suffix);
        if (writer === 'tag') expect(statSync(pin).ino).toBe(statSync(packed + suffix).ino);
        else expect(existsSync(pin)).toBe(false);
      }
    });

  it.skipIf(process.platform !== 'linux')('reclaims packed-store locks when cancelling a loose tag deletion', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'tag-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    git(repoRoot, 'tag', 'packed-tag', 'HEAD');
    git(repoRoot, 'pack-refs', '--all');
    git(repoRoot, 'tag', 'loose-tag', 'HEAD');
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const packed = join(common, 'packed-refs');
    const originalPacked = readFileSync(packed, 'utf8');
    const originalTag = git(repoRoot, 'rev-parse', 'refs/tags/loose-tag');
    const locks = ['refs/tags/loose-tag.lock', 'packed-refs.lock', 'packed-refs.new'];
    expect(originalPacked).toContain(' refs/tags/packed-tag\n');
    expect(originalPacked).not.toContain(' refs/tags/loose-tag\n');
    installGitHook('post-index-change', 'exec git tag -d loose-tag');
    const transaction = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/tags/loose-tag$" || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2500, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(transaction + '.ready')).toBe(true);
      // Git may discard an unchanged packed-refs.new before prepared.
      for (const lock of locks.slice(0, 2)) expect(existsSync(join(common, lock)), lock).toBe(true);
    } finally {
      await runner.dispose();
    }
    for (const lock of locks) expect(existsSync(join(common, lock)), lock).toBe(false);
    expect(readFileSync(packed, 'utf8')).toBe(originalPacked);
    expect(git(repoRoot, 'rev-parse', 'refs/tags/loose-tag')).toBe(originalTag);
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(repoRoot, 'tag', '-d', 'loose-tag');
    expect(git(repoRoot, 'for-each-ref', 'refs/tags/loose-tag')).toBe('');
    expect(readFileSync(packed, 'utf8')).toBe(originalPacked);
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

  it.skipIf(process.platform !== 'linux').each(['smudge', 'clean', 'diagnostic clean'])('releases a main-repository ref owned by a %s filter', async (scenario) => {
    const filter = scenario === 'smudge' ? 'smudge' : 'clean';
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
        const args = scenario === 'diagnostic clean'
          ? ['diff', '--name-only', '--diff-filter=U', '-z']
          : ['diff-files', '--quiet', '--ignore-submodules=all', '--'];
        await expect(runner.git(merger, ...args)).rejects.toBeInstanceOf(DrainTimeout);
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

  it.skipIf(process.platform !== 'linux')('tracks a detached setsid hook writer until termination', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'detached-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const ref = 'refs/heads/bookkeeping';
    const lock = join(git(repoRoot, 'rev-parse', '--absolute-git-dir'), ref + '.lock');
    const hook = installGitHook('post-index-change', [
      'setsid git update-ref ' + ref + ' HEAD </dev/null >/dev/null 2>&1 &',
      'echo $! > "$0.pid"',
      'sleep 60',
    ].join('\n'));
    const transaction = installGitHook('reference-transaction', [
      `[ "$1" = prepared ] && grep -q " ${ref}$" || exit 0`,
      'touch "$0.ready"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2000, merger, `refs/heads/${leaderBranch}`);
    let detached = 0;
    const running = runner.git(merger, 'read-tree', 'HEAD').then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await vi.waitFor(() => {
        expect(existsSync(transaction + '.ready')).toBe(true);
        expect(existsSync(hook + '.pid')).toBe(true);
      }, { timeout: 1500, interval: 10 });
      detached = Number(readFileSync(hook + '.pid', 'utf8'));
      expect(hasExited(detached)).toBe(false);
      expect(existsSync(lock)).toBe(true);
      expect(await running).toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
      if (detached && !hasExited(detached)) {
        try { process.kill(detached, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    expect(hasExited(detached)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(repoRoot, 'update-ref', ref, 'HEAD');
    expect(git(repoRoot, 'rev-parse', ref)).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  }, 10000);

  it.skipIf(process.platform !== 'linux')('tracks a detached setsid bash helper until it cannot launch Git', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'detached-bash-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const ref = 'refs/heads/bookkeeping';
    const flag = join(repoRoot, 'detached-bash-ran');
    vi.stubEnv('DETACHED_FLAG', flag);
    const hook = installGitHook('post-index-change', [
      `setsid bash -c 'sleep 2.5; touch "$DETACHED_FLAG"; git update-ref ${ref} HEAD' </dev/null >/dev/null 2>&1 &`,
      'echo $! > "$0.pid"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    let helper = 0;
    const running = runner.git(merger, 'read-tree', 'HEAD').then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await vi.waitFor(() => expect(existsSync(hook + '.pid')).toBe(true), { timeout: 1000, interval: 10 });
      helper = Number(readFileSync(hook + '.pid', 'utf8'));
      expect(hasExited(helper)).toBe(false);
      expect(await running).toBeInstanceOf(DrainTimeout);
      await new Promise(resolve => setTimeout(resolve, 1700));
      expect(existsSync(flag)).toBe(false);
      expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
    } finally {
      await runner.dispose();
      if (helper && !hasExited(helper)) {
        try { process.kill(helper, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    expect(hasExited(helper)).toBe(true);
  }, 10000);

  it.skipIf(process.platform !== 'linux')('publishes the batch handoff before opening per-ref pins', async () => {
    const { repoRoot } = config;
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const scratch = join(common, 'omc-drain-probe');
    mkdirSync(scratch);
    const sha = git(repoRoot, 'rev-parse', 'HEAD');
    const names = Array.from({ length: 10000 }, (_, index) => `refs/heads/handoff/${index}`);
    mkdirSync(join(common, 'refs/heads/handoff'), { recursive: true });
    for (const name of names) writeFileSync(join(common, name + '.lock'), '');
    installDrainHooks(common, join(common, 'hooks'), scratch, 'HEAD', join(common, 'HEAD.lock'));
    const proxy = readdirSync(scratch).find(name => name.startsWith('hooks-'))!;
    const child = spawn(join(scratch, proxy, 'reference-transaction'), ['prepared'], {
      cwd: repoRoot,
      detached: true,
      env: { ...process.env, GIT_DIR: common, GIT_TRACE2_PARENT_NAME: 'update-ref', OMC_DRAIN_WRITER: 'update-ref' },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const exited = new Promise(resolve => child.once('exit', resolve));
    try {
      child.stdin.end(names.map(name => `${'0'.repeat(40)} ${sha} ${name}\n`).join(''));
      const openRoot = join(scratch, 'open');
      await vi.waitFor(() => {
        const pinned = existsSync(openRoot) && readdirSync(openRoot, { withFileTypes: true }).some(entry => {
          if (!entry.isDirectory() || !entry.name.startsWith('transaction-')) return false;
          const dir = join(openRoot, entry.name, 'refs/heads/handoff');
          return existsSync(dir) && readdirSync(dir).length > 0;
        });
        expect(pinned).toBe(true);
      }, { timeout: 5000, interval: 1 });
      expect(readdirSync(scratch).some(name => /^transaction-\d+\.pending$/.test(name))).toBe(true);
    } finally {
      // The proxy forks a subshell while pinning; kill the whole group so no
      // orphan keeps writing into the fixture while it is removed.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
      }
      await exited;
    }
  }, 10000);

  it.skipIf(process.platform !== 'linux')('retains late pending multi-ref batch locks through timeout escalation', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'late-batch-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const batch = join(repoRoot, 'batch-input');
    writeFileSync(batch, [1, 2].map(index => `create refs/heads/late-${index} HEAD`).join('\n') + '\n');
    const locks = [1, 2].map(index => join(common, `refs/heads/late-${index}.lock`));
    vi.stubEnv('LATE_BATCH', batch);
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/late-1$" || exit 0',
      'touch "$0.ready"',
      'sleep 60',
    ].join('\n'));
    installGitHook('post-index-change', [
      'unset $(git rev-parse --local-env-vars)',
      'trap \'git update-ref --stdin < "$LATE_BATCH"\' TERM',
      'sleep 60 & wait',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2000, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    for (const lock of locks) expect(existsSync(lock), lock).toBe(false);
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(repoRoot, 'update-ref', 'refs/heads/late-1', 'HEAD');
    expect(git(repoRoot, 'rev-parse', 'refs/heads/late-1')).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  }, 10000);

  it.skipIf(process.platform !== 'linux')('pins writable packed-store descriptors created before reference hooks', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'packed-open-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    // A script wrapper keeps the executable name independent of the host's
    // sleep binary (some runners ship a multi-call binary that dispatches on
    // argv[0] and rejects being renamed to "git").
    const helper = join(repoRoot, 'git');
    writeFileSync(helper, '#!/bin/sh\nexec sleep "$@"\n', { mode: 0o755 });
    const locks = ['packed-refs.lock', 'packed-refs.new'].map(name => join(common, name));
    vi.stubEnv('FAKE_GIT', helper);
    vi.stubEnv('PACKED_LOCK', locks[0]);
    vi.stubEnv('PACKED_NEW', locks[1]);
    installGitHook('post-index-change', [
      '"$FAKE_GIT" 60 > "$PACKED_NEW" 2> "$PACKED_LOCK" &',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 4000, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      for (const lock of locks) expect(existsSync(lock), lock).toBe(true);
    } finally {
      await runner.dispose();
    }
    for (const lock of locks) expect(existsSync(lock), lock).toBe(false);
  }, 10000);

  it.skipIf(process.platform === 'win32').each([
    ['exec 9>file', 'exec 9>"$0.fd9"\n' + 'WRITE'],
    ['flock 9', '( flock 9 && WRITE ) 9>"$0.lock" || exit 1'],
  ])('writes refs from stdin while the hook holds fd 9 via %s', async (_mode, template) => {
    const handle = await start(); await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const write = `printf 'create refs/hook/%s/1 ${sha}\\n' "$$" | git update-ref --stdin || exit 1`;
    installGitHook('pre-merge-commit', template.replace('WRITE', () => write));
    expect((await drain(handle)).unmerged).toEqual([]);
    expect(git(config.repoRoot, 'for-each-ref', '--format=%(objectname)', 'refs/hook').trim()).toBe(sha);
  });

  it.skipIf(process.platform !== 'linux')('preserves capture for absolute children of external helpers', async () => {
    config.drainTimeoutMs = 2000;
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const executable = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const helper = join(repoRoot, 'git-bookkeeping');
    writeFileSync(helper, `#!/bin/sh\nexec "${executable}" update-ref refs/heads/bookkeeping HEAD\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${repoRoot}:${process.env.PATH}`);
    installGitHook('pre-merge-commit', 'git bookkeeping || exit 1');
    const validator = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/bookkeeping$" || exit 0',
      '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef . ] || exit 1',
      'trap \'[ /proc/$PPID/cwd -ef . ] && kill -CONT "$PPID"\' EXIT',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
      '',
    ].join('\n'));
    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    expect(existsSync(validator + '.ready')).toBe(true);
    expect(existsSync(join(repoRoot, '.git/refs/heads/bookkeeping.lock'))).toBe(false);
    git(repoRoot, 'update-ref', 'refs/heads/bookkeeping', 'HEAD');
    expect(git(repoRoot, 'rev-parse', 'refs/heads/bookkeeping')).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  }, 10000);

  it.skipIf(process.platform !== 'linux')('preserves capture for a same-store local push in a preserved hook', async () => {
    config.drainTimeoutMs = 2000;
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    installGitHook('pre-merge-commit', 'git push . HEAD:refs/heads/bookkeeping || exit 1');
    const validator = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/bookkeeping$" || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
      '',
    ].join('\n'));
    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    expect(existsSync(validator + '.ready')).toBe(true);
    expect(existsSync(join(repoRoot, '.git/refs/heads/bookkeeping.lock'))).toBe(false);
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(repoRoot, 'update-ref', 'refs/heads/bookkeeping', 'HEAD');
    expect(git(repoRoot, 'rev-parse', 'refs/heads/bookkeeping')).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  }, 10000);

  it.skipIf(process.platform !== 'linux')('pins prepared locks for an absolute hook-path override in a preserved hook', async () => {
    config.drainTimeoutMs = 2000;
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const alternate = join(repoRoot, 'alternate-hooks');
    mkdirSync(alternate);
    vi.stubEnv('ALT_HOOKS', alternate);
    const executable = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    installGitHook('pre-merge-commit', `exec "${executable}" -c core.hooksPath="$ALT_HOOKS" update-ref refs/heads/bookkeeping HEAD`);
    const validator = join(alternate, 'reference-transaction');
    writeFileSync(validator, [
      '#!/bin/sh',
      '[ "$1" = prepared ] && grep -q " refs/heads/bookkeeping$" || exit 0',
      '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef . ] || exit 1',
      'trap \'[ /proc/$PPID/cwd -ef . ] && kill -CONT "$PPID"\' EXIT',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
      '',
    ].join('\n'), { mode: 0o755 });
    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    expect(existsSync(validator + '.ready')).toBe(true);
    expect(existsSync(join(repoRoot, '.git/refs/heads/bookkeeping.lock'))).toBe(false);
    git(repoRoot, 'update-ref', 'refs/heads/bookkeeping', 'HEAD');
    expect(git(repoRoot, 'rev-parse', 'refs/heads/bookkeeping')).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  }, 10000);

  it.skipIf(process.platform === 'win32')('preserves -C before status in a preserved hook', () => {
    const { repoRoot, leaderBranch } = config;
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const scratch = join(common, 'status-hook-scratch');
    mkdirSync(scratch);
    const output = join(repoRoot, 'status-hook.out');
    writeFileSync(join(common, 'hooks', 'pre-commit'), [
      '#!/bin/sh',
      `git -C '${repoRoot}' status --porcelain > '${output}' || exit 1`,
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    const { scope } = installDrainHooks(common, join(common, 'hooks'), scratch, `refs/heads/${leaderBranch}`, join(common, `refs/heads/${leaderBranch}.lock`));
    writeFileSync(join(repoRoot, 'status-hook.txt'), 'status\n');
    git(repoRoot, 'add', 'status-hook.txt');
    execFileSync('git', [
      '-C', repoRoot, '-c', `include.path=${scope}`,
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '-m', 'status hook',
    ], { encoding: 'utf8' });
    expect(readFileSync(output, 'utf8')).toContain('status-hook.txt');
  });

  it.skipIf(process.platform !== 'linux')('terminates the Git group when lock capture cannot create a pin directory', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'capture-error-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const altHooks = join(repoRoot, 'alt-capture-hooks');
    mkdirSync(altHooks);
    const transaction = join(altHooks, 'reference-transaction');
    writeFileSync(transaction,
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\nexit 0\n', { mode: 0o755 });
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    installGitHook('post-index-change', [
      'trap "" TERM',
      'mkdir -p "$OMC_DRAIN_RESERVATION"',
      ': > "$OMC_DRAIN_RESERVATION/refs"',
      `exec '${realGit}' -c 'core.hooksPath=${altHooks}' update-ref refs/heads/capture-error HEAD`,
      'exit 0',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(transaction + '.ready')).toBe(true);
    } finally {
      await runner.dispose();
    }
  }, 10000);

  it.skipIf(process.platform !== 'linux')('reclaims HEAD and leader locks after a killed update-ref HEAD in the main worktree', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'head-main-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const leaderRef = `refs/heads/${leaderBranch}`;
    const oldSha = git(repoRoot, 'rev-parse', 'HEAD');
    const newSha = git(repoRoot, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'head target');
    const altHooks = join(repoRoot, 'head-main-hooks');
    mkdirSync(altHooks);
    const validator = join(altHooks, 'reference-transaction');
    writeFileSync(validator, [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('REAL_GIT', execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim());
    vi.stubEnv('ALT_HOOKS', altHooks);
    vi.stubEnv('MAIN_DIR', repoRoot);
    vi.stubEnv('HEAD_SHA', newSha);
    installGitHook('post-index-change', [
      'unset $(git rev-parse --local-env-vars)',
      'exec "$REAL_GIT" -C "$MAIN_DIR" -c core.hooksPath="$ALT_HOOKS" update-ref HEAD "$HEAD_SHA"',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(validator + '.ready')).toBe(true);
      expect(existsSync(join(common, 'HEAD.lock'))).toBe(true);
      expect(existsSync(join(common, leaderRef + '.lock'))).toBe(true);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(join(common, 'HEAD.lock'))).toBe(false);
    expect(existsSync(join(common, leaderRef + '.lock'))).toBe(false);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(oldSha);
    git(repoRoot, 'update-ref', 'HEAD', newSha);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(newSha);
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(newSha);
  }, 10000);

  it.skipIf(process.platform !== 'linux')('reclaims linked-worktree HEAD and branch locks after a killed update-ref --stdin HEAD', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'head-linked-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const linked = join(repoRoot, '..', 'head-linked-target');
    git(repoRoot, 'worktree', 'add', '--force', '-b', 'head-linked-branch', linked, leaderBranch);
    const linkedDir = git(linked, 'rev-parse', '--absolute-git-dir');
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const oldSha = git(linked, 'rev-parse', 'HEAD');
    const newSha = git(repoRoot, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'linked head target');
    const batch = join(repoRoot, 'head-linked-batch');
    writeFileSync(batch, `update HEAD ${newSha}\n`);
    const altHooks = join(repoRoot, 'head-linked-hooks');
    mkdirSync(altHooks);
    const validator = join(altHooks, 'reference-transaction');
    writeFileSync(validator, [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('REAL_GIT', execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim());
    vi.stubEnv('ALT_HOOKS', altHooks);
    vi.stubEnv('LINKED_DIR', linked);
    vi.stubEnv('HEAD_BATCH', batch);
    installGitHook('post-index-change', [
      'unset $(git rev-parse --local-env-vars)',
      'exec "$REAL_GIT" -C "$LINKED_DIR" -c core.hooksPath="$ALT_HOOKS" update-ref --stdin < "$HEAD_BATCH"',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(validator + '.ready')).toBe(true);
      expect(existsSync(join(linkedDir, 'HEAD.lock'))).toBe(true);
      expect(existsSync(join(common, 'refs/heads/head-linked-branch.lock'))).toBe(true);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(join(linkedDir, 'HEAD.lock'))).toBe(false);
    expect(existsSync(join(common, 'refs/heads/head-linked-branch.lock'))).toBe(false);
    expect(git(linked, 'rev-parse', 'HEAD')).toBe(oldSha);
    git(linked, 'update-ref', 'HEAD', newSha);
    expect(git(linked, 'rev-parse', 'HEAD')).toBe(newSha);
  }, 10000);

  it.skipIf(process.platform !== 'linux')('reclaims a --no-deref HEAD lock without changing the branch', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'head-noderef-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const leaderRef = `refs/heads/${leaderBranch}`;
    const oldSha = git(repoRoot, 'rev-parse', 'HEAD');
    const newSha = git(repoRoot, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'head no-deref');
    const altHooks = join(repoRoot, 'head-noderef-hooks');
    mkdirSync(altHooks);
    const validator = join(altHooks, 'reference-transaction');
    writeFileSync(validator, [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('REAL_GIT', execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim());
    vi.stubEnv('ALT_HOOKS', altHooks);
    vi.stubEnv('MAIN_DIR', repoRoot);
    vi.stubEnv('HEAD_SHA', newSha);
    installGitHook('post-index-change', [
      'unset $(git rev-parse --local-env-vars)',
      'exec "$REAL_GIT" -C "$MAIN_DIR" -c core.hooksPath="$ALT_HOOKS" update-ref --no-deref HEAD "$HEAD_SHA"',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(validator + '.ready')).toBe(true);
      expect(existsSync(join(common, 'HEAD.lock'))).toBe(true);
      expect(existsSync(join(common, leaderRef + '.lock'))).toBe(false);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(join(common, 'HEAD.lock'))).toBe(false);
    expect(existsSync(join(common, leaderRef + '.lock'))).toBe(false);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(oldSha);
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(oldSha);
    git(repoRoot, 'update-ref', 'HEAD', newSha);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(newSha);
  }, 10000);
  it.skipIf(process.platform !== 'linux')('reclaims locks for a non-HEAD symbolic ref chain after a killed update-ref', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'alias-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const leaderRef = `refs/heads/${leaderBranch}`;
    const aliasRef = 'refs/heads/alias-target';
    git(repoRoot, 'symbolic-ref', aliasRef, leaderRef);
    const oldSha = git(repoRoot, 'rev-parse', leaderRef);
    const newSha = git(repoRoot, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'alias target');
    const altHooks = join(repoRoot, 'alias-hooks');
    mkdirSync(altHooks);
    const validator = join(altHooks, 'reference-transaction');
    writeFileSync(validator, [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('REAL_GIT', execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim());
    vi.stubEnv('ALT_HOOKS', altHooks);
    vi.stubEnv('MAIN_DIR', repoRoot);
    vi.stubEnv('ALIAS_REF', aliasRef);
    vi.stubEnv('ALIAS_SHA', newSha);
    installGitHook('post-index-change', [
      'unset $(git rev-parse --local-env-vars)',
      'exec "$REAL_GIT" -C "$MAIN_DIR" -c core.hooksPath="$ALT_HOOKS" update-ref "$ALIAS_REF" "$ALIAS_SHA"',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(validator + '.ready')).toBe(true);
      expect(existsSync(join(common, aliasRef + '.lock'))).toBe(true);
      expect(existsSync(join(common, leaderRef + '.lock'))).toBe(true);
      expect(existsSync(join(common, 'HEAD.lock'))).toBe(true);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(join(common, aliasRef + '.lock'))).toBe(false);
    expect(existsSync(join(common, leaderRef + '.lock'))).toBe(false);
    expect(existsSync(join(common, 'HEAD.lock'))).toBe(false);
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(oldSha);
    git(repoRoot, 'update-ref', aliasRef, newSha);
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(newSha);
  }, 10000);
});
