import { startWindowsDrainGit } from '../windows-drain-git.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture, hasExited } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { createDrainGit, DrainTimeout, recoverDrainReservation } from '../drain-git.js';
import { installDrainHooks } from '../drain-hook-proxy.js';

describe('Team drain Git hook configuration', () => {
  const { setup, cleanup, start, drain, ancestryStatus, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it.each([
    ['diff-index', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD', '--'],
    ['diff-files', '--quiet', '--ignore-submodules=all', '--'],
    ['status', '--porcelain'],
  ])('does not launch an untracked fsmonitor during %s', async (command, ...args) => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'monitor-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const runner = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'reset', '--hard', 'HEAD');
      const monitor = installGitHook('monitor', 'touch "$0.ran"; exit 1');
      git(repoRoot, 'config', 'core.fsmonitor', monitor.replaceAll('\\', '/'));
      const cwd = command === 'status' ? fixture.workers[0].worktreePath : merger;
      git(cwd, command, ...args);
      unlinkSync(monitor + '.ran');
      await runner.git(cwd, command, ...args);
      expect(existsSync(monitor + '.ran')).toBe(false);
    } finally {
      await runner.dispose();
    }
  });

  it('honors a commit-msg veto installed during pre-merge-commit', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    installGitHook('reference-transaction', 'cat >/dev/null');
    const staged = installGitHook('validator', 'touch "$0.ran"; exit 1');
    installGitHook('pre-merge-commit', 'mv "${0%/*}/validator" "${0%/*}/commit-msg" || exit 1');
    expect((await drain(handle)).unmerged).toHaveLength(1);
    expect(existsSync(join(dirname(staged), 'commit-msg.ran'))).toBe(true);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it.each([
    ['pipe', `printf 'create refs/hook/%s/1 SHA\\n' "$$" | git update-ref --stdin || exit 1`],
    ['heredoc', 'git update-ref --stdin <<EOF || exit 1\ncreate refs/hook/$$/1 SHA\nEOF'],
  ])('writes refs from a %s hook stdin', async (_mode, body) => {
    const handle = await start(); await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    installGitHook('pre-merge-commit', body.replace('SHA', sha));
    expect((await drain(handle)).unmerged).toEqual([]);
    expect(git(config.repoRoot, 'for-each-ref', '--format=%(objectname)', 'refs/hook').trim()).toBe(sha);
  });

  it('does not launch an fsmonitor installed by a rejecting pre-merge-commit during failed-merge diagnosis', async () => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const monitor = installGitHook('monitor', 'touch "$0.ran"; exit 1');
    const hook = installGitHook('pre-merge-commit', [
      'git config core.fsmonitor "${0%/*}/monitor" || exit 1',
      'touch "$0.ran"',
      'exit 1',
    ].join('\n'));

    expect((await drain(handle)).unmerged).toHaveLength(1);
    expect(existsSync(hook + '.ran')).toBe(true);
    expect(existsSync(monitor + '.ran')).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);

    // The same diagnostic outside the drain must invoke the installed executable.
    git(repoRoot, 'diff', '--name-only', '--diff-filter=U', '-z');
    expect(existsSync(monitor + '.ran')).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('waits for redirected hook writers after Git exits and stops them at the deadline', async () => {
    const { repoRoot, leaderBranch } = config;
    const ref = 'refs/heads/after-background-writer';
    const hook = installGitHook('post-checkout', [
      'echo "$PPID" > "$0.git-pid"',
      // Redirect every pipe so Git can close while its process group is still live.
      'sh -c \'trap "" TERM; while :; do echo writing >> "$1.writes"; sleep 0.05; done\' writer "$0" </dev/null >/dev/null 2>&1 &',
      'echo "$!" > "$0.writer-pid"',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2000, repoRoot, `refs/heads/${leaderBranch}`);
    let settled = false;
    const sequence = runner.git(repoRoot, 'checkout', '--detach', 'HEAD')
      .then(() => runner.git(repoRoot, 'update-ref', ref, 'HEAD'))
      .then(
        () => { settled = true; return undefined; },
        (error: unknown) => { settled = true; return error; },
      );
    try {
      await vi.waitFor(() => {
        expect(existsSync(hook + '.writes')).toBe(true);
        expect(existsSync(hook + '.writer-pid')).toBe(true);
        expect(hasExited(Number(readFileSync(hook + '.git-pid', 'utf8')))).toBe(true);
      }, { timeout: 1000, interval: 10 });
      const writer = Number(readFileSync(hook + '.writer-pid', 'utf8'));
      expect(hasExited(writer)).toBe(false);
      expect(settled).toBe(false);
      expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', ref)).toBe('');

      expect(await sequence).toBeInstanceOf(DrainTimeout);
      await vi.waitFor(() => expect(hasExited(writer)).toBe(true), { timeout: 1000, interval: 10 });
      expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
      const writes = readFileSync(hook + '.writes', 'utf8');
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(readFileSync(hook + '.writes', 'utf8')).toBe(writes);
    } finally {
      // Clean up even when a regression lets the first command return early.
      if (existsSync(hook + '.writer-pid')) {
        const writer = Number(readFileSync(hook + '.writer-pid', 'utf8'));
        if (!hasExited(writer)) {
          const group = Number(readFileSync(hook + '.git-pid', 'utf8'));
          try {
            process.kill(-group, 'SIGKILL');
          } catch (error) {
            expect((error as NodeJS.ErrnoException).code).toBe('ESRCH');
          }
          await vi.waitFor(() => expect(hasExited(writer)).toBe(true), { timeout: 1000, interval: 10 });
        }
      }
      await sequence;
      await runner.dispose();
    }
  }, 10000);

  it.skipIf(process.platform !== 'linux').each(['direct', 'alias'])('tracks same-repository writers using an alternate hooks directory (%s)', async mode => {
    config.drainTimeoutMs = 2000;
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const hooks = join(repoRoot, 'alternate-hooks');
    mkdirSync(hooks);
    vi.stubEnv('ALTERNATE_HOOKS', hooks);
    if (mode === 'alias') git(repoRoot, 'config', 'alias.record', `-c core.hooksPath=${hooks} update-ref`);
    installGitHook('pre-merge-commit', mode === 'alias'
      ? 'git record refs/heads/bookkeeping HEAD || exit 1'
      : 'git -c core.hooksPath="$ALTERNATE_HOOKS" update-ref refs/heads/bookkeeping HEAD || exit 1');
    const transaction = join(hooks, 'reference-transaction');
    writeFileSync(transaction, [
      '#!/bin/sh',
      '[ "$1" = prepared ] && grep -q " refs/heads/bookkeeping$" || exit 0',
      '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef . ] || exit 1',
      mode === 'alias' ? 'trap "" TERM' : 'trap \'[ /proc/$PPID/cwd -ef . ] && kill -CONT "$PPID"\' EXIT',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
      '',
    ].join('\n'), { mode: 0o755 });

    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    expect(existsSync(transaction + '.ready')).toBe(true);
    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/bookkeeping')).toBe('');
    expect(existsSync(join(repoRoot, '.git/refs/heads/bookkeeping.lock'))).toBe(false);

    writeFileSync(transaction, '#!/bin/sh\ncat >/dev/null\necho "$1" >> "$0.retry"\n', { mode: 0o755 });
    // Newer Git also sends a preparing phase. Require the full native sequence.
    git(repoRoot, '-c', `core.hooksPath=${hooks}`, 'update-ref', 'refs/heads/control', 'HEAD');
    const phases = readFileSync(transaction + '.retry', 'utf8').trim().split('\n');
    expect(phases.slice(-2)).toEqual(['prepared', 'committed']);
    unlinkSync(transaction + '.retry');
    const retryCommand = mode === 'alias' ? ['record'] : ['-c', `core.hooksPath=${hooks}`, 'update-ref'];
    git(repoRoot, ...retryCommand, 'refs/heads/bookkeeping', 'HEAD');
    expect(readFileSync(transaction + '.retry', 'utf8').trim().split('\n')).toEqual(phases);
    expect(git(repoRoot, 'rev-parse', 'refs/heads/bookkeeping')).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  }, 10000);

  it.skipIf(process.platform !== 'linux').each([
    'refs/worktree/probe', 'HEAD', 'worktrees/nested-detached/HEAD', 'worktrees/nested-detached/refs/worktree/probe',
  ])('recovers a nested writer in a different detached linked worktree (%s)', async name => {
    const ref = name.replace(/^worktrees\/nested-detached\//, '');
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'nested-merger');
    const other = join(repoRoot, '..', 'nested-detached');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    git(repoRoot, 'worktree', 'add', '--detach', other, 'HEAD');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const otherDir = git(other, 'rev-parse', '--absolute-git-dir');
    const base = git(other, 'rev-parse', 'HEAD');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const lock = join(otherDir, `${ref}.lock`);
    vi.stubEnv('OTHER_WORKTREE', ref === name ? other : repoRoot);
    installGitHook('post-index-change', [
      'unset $(git rev-parse --local-env-vars)',
      `git -C "$OTHER_WORKTREE" update-ref ${name} ${sha} || exit 1`,
    ].join('\n'));
    const transaction = installGitHook('reference-transaction', [
      `[ "$1" = prepared ] && grep -q " ${name}$" || exit 0`,
      '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef "$OTHER_WORKTREE" ] || exit 1',
      'trap "" TERM',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2000, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(transaction + '.ready')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(join(dir, 'index.lock'))).toBe(false);
    expect(readdirSync(dir).filter(name => name.startsWith('omc-drain-'))).toEqual([]);
    expect(git(other, 'rev-parse', 'HEAD')).toBe(base);
    if (ref !== 'HEAD') expect(git(other, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(base);

    installGitHook('reference-transaction', 'cat >/dev/null');
    const retry = createDrainGit(Date.now() + 5000, merger, leaderRef);
    try {
      await retry.git(merger, 'read-tree', 'HEAD');
    } finally {
      await retry.dispose();
    }
    expect(git(other, 'rev-parse', ref)).toBe(sha);
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(base);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(join(dir, 'index.lock'))).toBe(false);
  }, 10000);

  it.skipIf(process.platform !== 'linux')('runs the installed git-subtree split inside a merge hook', async context => {
    const { repoRoot } = config;
    // Some Git installations omit contrib commands; use the system installation when available.
    const binary = ['git', '/usr/bin/git'].find(candidate => {
      const result = spawnSync(candidate, ['--exec-path'], { encoding: 'utf8' });
      return result.status === 0 && existsSync(join(result.stdout.trim(), 'git-subtree'));
    });
    if (!binary) {
      context.skip();
      return;
    }
    if (binary !== 'git') vi.stubEnv('PATH', `${dirname(binary)}:${process.env.PATH}`);
    mkdirSync(join(repoRoot, 'subdir'));
    writeFileSync(join(repoRoot, 'subdir/file.txt'), 'subtree content\n');
    git(repoRoot, 'add', 'subdir');
    git(repoRoot, 'commit', '-qm', 'Add subtree content');
    // Prove the real helper works natively before exercising drain's Git dispatch.
    const native = git(repoRoot, 'subtree', 'split', '--prefix=subdir', 'HEAD');
    expect(git(repoRoot, 'show', `${native}:file.txt`)).toBe('subtree content');

    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    installGitHook('reference-transaction', 'cat >/dev/null');
    const hook = installGitHook('pre-merge-commit', 'git subtree split --prefix=subdir HEAD > "$0.split" || exit 1');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(readFileSync(hook + '.split', 'utf8').trim()).toBe(native);
    expect(ancestryStatus(sha)).toBe(0);
  }, 10000);

  it.skipIf(process.platform !== 'linux')('runs an external git helper from pre-push during a nested push in a merge hook', async () => {
    const { repoRoot } = config;
    const tools = join(repoRoot, '..', 'hello-tools');
    mkdirSync(tools, { recursive: true });
    const helper = join(tools, 'git-hello');
    writeFileSync(helper, '#!/bin/sh\ntouch "$0.ran"\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${tools}:${process.env.PATH}`);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    installGitHook('reference-transaction', 'cat >/dev/null');
    installGitHook('pre-merge-commit', 'git push -q . HEAD:refs/heads/bookkeeping || exit 1');
    installGitHook('pre-push', 'git hello || exit 1');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(existsSync(helper + '.ran')).toBe(true);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/bookkeeping')).toBe('refs/heads/bookkeeping');
    expect(ancestryStatus(sha)).toBe(0);
  }, 10000);

  it.skipIf(process.platform !== 'linux').each([
    'preview', 'driver packing', 'external diff', 'absolute external diff', 'status monitor', 'ls-files monitor',
    'common HEAD', 'detached HEAD', 'qualified HEAD', 'foreign HEAD', 'discovered HEAD', 'delayed monitor', 'post-TERM monitor',
  ])('releases nested writer locks during %s', async mode => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'writer-merger');
    const sha = await fixture.commitFile('worker-1', 'both.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'both.txt'), 'leader\n');
    git(repoRoot, 'add', 'both.txt');
    git(repoRoot, 'commit', '-qm', 'Leader edit');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const packing = mode === 'driver packing';
    const preview = mode === 'preview' || packing;
    const foreign = mode === 'foreign HEAD';
    const lock = join(repoRoot, packing ? '.git/refs/tags/probe.lock' : '.git/HEAD.lock');
    const ref = packing ? 'refs/tags/probe' : preview || mode.endsWith('external diff') || mode.endsWith(' monitor')
      ? 'refs/heads/bookkeeping' : foreign ? `refs/heads/${leaderBranch}` : mode === 'qualified HEAD' ? 'main-worktree/HEAD' : 'HEAD';
    if (preview) {
      writeFileSync(join(repoRoot, '.git/info/attributes'), 'both.txt merge=probe\n');
      if (packing) {
        git(repoRoot, 'tag', 'probe');
        writeFileSync(lock, 'other writer');
      }
      git(repoRoot, 'config', 'merge.probe.driver', packing ? 'git pack-refs --no-prune' : `git update-ref ${ref} HEAD`);
    } else if (mode.endsWith(' monitor')) {
      const monitor = installGitHook('monitor', `exec git update-ref ${ref} HEAD`);
      vi.stubEnv('MONITOR', monitor);
      const probe = mode === 'status monitor' ? 'status --porcelain' : 'ls-files --modified';
      installGitHook('post-index-change', `git -c core.fsmonitor="$MONITOR" ${probe}`);
    } else if (mode.endsWith('external diff')) {
      const executable = mode === 'external diff' ? 'git' : git(repoRoot, '-c', 'alias.locate=!command -v git', 'locate');
      const helper = installGitHook('diff-helper', `exec "${executable}" update-ref ${ref} HEAD`);
      git(repoRoot, 'config', 'diff.external', helper);
      installGitHook('post-index-change', 'git diff --cached --ext-diff HEAD');
    } else if (mode === 'discovered HEAD') {
      git(repoRoot, 'checkout', '--detach');
      vi.stubEnv('MAIN_DIR', repoRoot);
      installGitHook('post-index-change', `unset $(git rev-parse --local-env-vars); git -C "$MAIN_DIR" update-ref HEAD ${sha}`);
    } else {
      // A detached HEAD forces a direct HEAD transaction on all Git versions.
      if (mode !== 'common HEAD') git(repoRoot, 'checkout', '--detach');
      if (foreign) writeFileSync(lock, 'other writer');
      const writer = mode === 'qualified HEAD' ? 'git' : 'git --git-dir="$(git rev-parse --git-common-dir)"';
      installGitHook('post-index-change', `${writer} update-ref ${ref} ${sha}`);
    }
    const transaction = installGitHook('reference-transaction', [
      // Git may report the resolved branch rather than the symbolic HEAD.
      mode === 'common HEAD'
        ? `[ "$1" = prepared ] && grep -Eq " (HEAD|refs/heads/${leaderBranch})$" || exit 0`
        : `[ "$1" = prepared ] && grep -q " ${ref}$" || exit 0`,
      '[ "$(cat /proc/$PPID/comm)" = git ] || exit 1',
      'trap \'kill -CONT "$PPID"\' EXIT',
      ...(mode === 'delayed monitor' ? ['trap "" TERM'] : []),
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2000, merger, `refs/heads/${leaderBranch}`);
    try {
      if (preview) await runner.git(merger, 'read-tree', 'HEAD');
      const [, major, minor] = /git version (\d+)\.(\d+)/.exec(git(repoRoot, '--version'))!;
      const base = Number(major) === 2 && Number(minor) < 38 ? 'HEAD^' : '--write-tree';
      const args = preview ? ['merge-tree', base, 'HEAD', sha] : ['read-tree', sha];
      // Stall across the deadline so the timer runs after the original grace period.
      const stallAt = mode === 'delayed monitor' ? -250 : mode === 'post-TERM monitor' ? 25 : undefined;
      const stall = stallAt === undefined ? undefined : setTimeout(
        () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600),
        runner.deadline + stallAt - Date.now(),
      );
      try {
        await expect(runner.git(merger, ...args)).rejects.toBeInstanceOf(DrainTimeout);
      } finally {
        clearTimeout(stall);
      }
    } finally {
      await runner.dispose();
    }
    expect(existsSync(transaction + '.ready')).toBe(true);
    if (foreign || packing) expect(readFileSync(lock, 'utf8')).toBe('other writer');
    else if (!preview) expect(existsSync(lock)).toBe(false);
    installGitHook('reference-transaction', 'cat >/dev/null');
    if (packing) git(repoRoot, 'pack-refs', '--no-prune');
    else git(repoRoot, 'update-ref', ref, 'HEAD');
  }, 10000);

  it.skipIf(process.platform !== 'linux').each([1, 2])('preserves a foreign packed lock when verifying %i loose refs', async count => {
    config.drainTimeoutMs = 2000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    git(config.repoRoot, 'pack-refs', '--all');
    const refs = Array.from({ length: count }, (_, i) => `refs/heads/check-${i}`);
    for (const ref of refs) git(config.repoRoot, 'update-ref', ref, 'HEAD');
    const lock = join(config.repoRoot, '.git/packed-refs.lock');
    // Contend only with verify, not earlier ref transactions during merge setup.
    const hook = installGitHook('pre-merge-commit', [
      'lock=$(git rev-parse --git-path packed-refs.lock) || exit 1',
      '(set -C; printf foreign > "$lock") || exit 1',
      'git update-ref --stdin < "$0.batch" || exit 1',
    ].join('\n'));
    writeFileSync(hook + '.batch', refs.map(ref => `verify ${ref} HEAD\n`).join(''));
    const transaction = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/check-0$" || exit 0',
      'touch "$0.ready"',
      'sleep 6',
    ].join('\n'));
    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    expect(existsSync(transaction + '.ready')).toBe(true);
    expect(readFileSync(lock, 'utf8')).toBe('foreign');
  }, 10000);

  it.skipIf(process.platform !== 'linux')('journals only the regular-file stdin remaining after a hook read', async () => {
    const { repoRoot, leaderBranch } = config;
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const sha = git(repoRoot, 'rev-parse', 'HEAD');
    const scratch = join(common, 'stdin-offset-scratch');
    mkdirSync(scratch);
    const skippedRef = 'refs/heads/consumed-before-update-ref';
    const actualRef = 'refs/heads/actual-update-ref';
    const skippedLine = `create ${skippedRef} ${sha}\n`;
    const actualLine = `create ${actualRef} ${sha}\n`;
    const batch = join(repoRoot, 'offset.batch');
    writeFileSync(batch, skippedLine + actualLine);
    const observed = join(repoRoot, 'observed-intent');
    const originalHooks = join(common, 'hooks');
    mkdirSync(originalHooks, { recursive: true });
    writeFileSync(join(originalHooks, 'reference-transaction'), [
      '#!/bin/sh',
      'if [ "$1" = prepared ]; then',
      '  cat >/dev/null',
      '  for input in "$SCRATCH"/transaction-*.input; do',
      '    [ -f "$input" ] && cat "$input" > "$OBSERVED"',
      '  done',
      'fi',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    const { bin } = installDrainHooks(
      common, originalHooks, scratch, `refs/heads/${leaderBranch}`, join(common, `refs/heads/${leaderBranch}.lock`),
    );
    const fd = openSync(batch, 'r');
    const skippedBytes = Buffer.from(skippedLine);
    const consumed = Buffer.alloc(skippedBytes.length);
    expect(readSync(fd, consumed, 0, consumed.length, null)).toBe(consumed.length);
    try {
      const child = spawn(join(bin, 'git'), ['update-ref', '--stdin'], {
        cwd: repoRoot,
        stdio: [fd, 'pipe', 'pipe'],
        env: { ...process.env, OMC_DRAIN_RESERVATION: scratch, SCRATCH: scratch, OBSERVED: observed },
      });
      let stderr = '';
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.stdout?.resume();
      const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
      });
      expect(code, stderr || String(signal)).toBe(0);
      expect(readFileSync(observed, 'utf8')).toBe(actualLine);
      expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', actualRef).trim()).toBe(actualRef);
      expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', skippedRef)).toBe('');
    } finally {
      closeSync(fd);
    }
  });

  it.skipIf(process.platform !== 'linux').each(['create', 'mixed', 'loose', 'single', 'leader', 'primary', 'linked'])('pins a whole prepared update-ref batch before cancellation (%s)', async mode => {
    config.drainTimeoutMs = 3000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const target = mode === 'primary' ? config.repoRoot : mode === 'linked' ? fixture.workers[0].worktreePath : undefined;
    const hook = installGitHook('pre-merge-commit', (target ? `unset $(git rev-parse --local-env-vars)\ngit -C "${target}"` : 'git') + ' update-ref --stdin < "$0.batch" || exit 1');
    if (mode !== 'create') {
      git(config.repoRoot, 'branch', 'remove-packed');
      git(config.repoRoot, 'pack-refs', '--all');
      git(config.repoRoot, 'branch', 'remove-loose');
    }
    writeFileSync(hook + '.batch', Array.from({ length: mode === 'single' ? 0 : 2000 }, (_, i) =>
      `create refs/heads/batch/${i} ${sha}\n`).join('') +
      (target ? `create refs/worktree/probe ${sha}\n` : '') +
      (mode === 'leader' ? `verify refs/heads/${config.leaderBranch} HEAD\n` : '') +
      (mode !== 'create' ? 'delete refs/heads/remove-loose\n' : '') +
      (mode === 'mixed' ? 'delete refs/heads/remove-packed\n' : ''));
    const transaction = installGitHook('reference-transaction', [
      mode === 'single' ? '[ "$1" = prepared ] && grep -q " refs/heads/remove-loose$" || exit 0'
        : '[ "$1" = prepared ] && grep -q " refs/heads/batch/1999$" || exit 0',
      '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef . ] || exit 1',
      'trap \'[ /proc/$PPID/cwd -ef . ] && kill -CONT "$PPID"\' EXIT',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
    ].join('\n'));
    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    const locks = join(config.repoRoot, '.git/refs/heads/batch');
    expect(existsSync(locks) ? readdirSync(locks).length : 0).toBe(0);
    expect(existsSync(transaction + '.ready')).toBe(true);
    if (target) expect(existsSync(join(git(target, 'rev-parse', '--absolute-git-dir'), 'refs/worktree/probe.lock'))).toBe(false);
    if (mode === 'leader') {
      expect(existsSync(join(config.repoRoot, '.git/refs/heads', config.leaderBranch + '.lock'))).toBe(false);
    }
    if (mode !== 'create') {
      installGitHook('reference-transaction', 'cat >/dev/null');
      git(config.repoRoot, 'branch', '-D', 'remove-packed', 'remove-loose');
    }
  }, 10000);

  it.skipIf(process.platform !== 'linux')('defers a 5000-ref prepared create batch until manual reservation recovery', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'large-batch-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const batch = Array.from({ length: 5000 }, (_, i) =>
      `create refs/heads/batch/${i} ${sha}\n`).join('');
    const hook = installGitHook('post-index-change', 'git update-ref --stdin < "$0.batch" || exit 1');
    writeFileSync(hook + '.batch', batch);
    const transaction = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/batch/4999$" || exit 0',
      '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef . ] || exit 1',
      'trap \'[ /proc/$PPID/cwd -ef . ] && kill -CONT "$PPID"\' EXIT',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));
    // Allow the real writer and pin capture ample time on slower CI filesystems.
    const runner = createDrainGit(Date.now() + 15000, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(transaction + '.ready')).toBe(true);
    } finally {
      await runner.dispose();
    }
    const indexLock = join(dir, 'index.lock');
    expect(existsSync(indexLock)).toBe(true);
    const reservation = join(dir, JSON.parse(readFileSync(indexLock, 'utf8')).name);
    expect(existsSync(join(reservation, 'owner'))).toBe(true);
    expect(existsSync(join(reservation, 'deferred'))).toBe(true);
    const locks = join(repoRoot, '.git/refs/heads/batch');
    expect(readdirSync(locks).filter(name => name.endsWith('.lock'))).toHaveLength(5000);

    recoverDrainReservation(dir, leaderRef);

    expect(existsSync(indexLock)).toBe(false);
    expect(existsSync(reservation)).toBe(false);
    expect(readdirSync(dir).filter(name => name.startsWith('omc-drain-'))).toEqual([]);
    expect(existsSync(locks) ? readdirSync(locks).length : 0).toBe(0);
    expect(existsSync(join(repoRoot, '.git', leaderRef + '.lock'))).toBe(false);
    expect(existsSync(join(repoRoot, '.git/packed-refs.lock'))).toBe(false);
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(merger, 'read-tree', 'HEAD');
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/batch').split('\n')).toHaveLength(5000);
  }, 60000);

  it.skipIf(process.platform === 'win32')('keeps foreign validators active in smudge filters', async () => {
    const { repoRoot, leaderBranch } = config;
    const other = join(repoRoot, '..', 'other');
    git(repoRoot, 'clone', '--local', repoRoot, other);
    const validator = join(other, '.git/hooks/pre-commit');
    writeFileSync(validator, '#!/bin/sh\ntouch "$0.ran"; exit 1\n', { mode: 0o755 });
    vi.stubEnv('OTHER', other);
    const merger = join(repoRoot, '..', 'filter-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const sha = await fixture.commitFile(fixture.workers[0].name, 'z.bin', 'last\n');
    installGitHook('reference-transaction', 'cat >/dev/null');
    writeFileSync(join(merger, '.gitattributes'), 'z.bin filter=probe\n');
    git(merger, 'config', 'filter.probe.smudge',
      'unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR; git -C "$OTHER" -c user.name=test -c user.email=test@example.org commit --allow-empty -qm probe; cat');
    const runner = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      await runner.git(merger, 'reset', '--hard', sha);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(validator + '.ran')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('recovers resolve strategy additions outside the preview tree', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'old'));
    writeFileSync(join(repoRoot, 'old/base'), 'base\n');
    git(repoRoot, 'add', 'old');
    git(repoRoot, 'commit', '-qm', 'Add directory');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    git(repoRoot, 'mv', 'old', 'new');
    git(repoRoot, 'commit', '-qm', 'Rename directory');
    git(repoRoot, 'config', 'merge.directoryRenames', 'true');
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '-s resolve');
    const merger = join(repoRoot, '..', 'resolve-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    await fixture.commitFile(worker.name, 'old/a.txt', 'first\n');
    const sha = await fixture.commitFile(worker.name, 'z.bin', 'last\n');
    // Construct the directory-rename preview even on Git without merge-tree --write-tree.
    git(merger, 'read-tree', sha);
    git(merger, 'update-index', '--force-remove', 'old/a.txt', 'old/base');
    for (const file of ['a.txt', 'base']) {
      git(merger, 'update-index', '--add', '--cacheinfo', `100644,${git(merger, 'rev-parse', `${sha}:old/${file}`)},new/${file}`);
    }
    const preview = git(merger, 'write-tree');
    git(merger, 'read-tree', 'HEAD');
    writeFileSync(join(merger, '.gitattributes'), 'z.bin filter=slow\n');
    git(merger, 'config', 'filter.slow.smudge', 'cat; cp old/a.txt observed && sleep 5');
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      await runner.prepareCheckout(git(merger, 'rev-parse', 'HEAD'), preview, sha);
      await expect(runner.git(merger, 'merge', '--no-ff', '--no-edit', sha)).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(readFileSync(join(merger, 'observed'), 'utf8')).toBe('first\n');
    expect(existsSync(join(merger, 'old/a.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each(['push', 'strip'])('recovers subtree strategy additions outside the preview tree (%s)', async direction => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const moved = direction === 'push' ? repoRoot : worker.worktreePath;
    mkdirSync(join(moved, 'subdir'));
    git(moved, 'mv', 'README.md', 'subdir/README.md');
    git(moved, 'commit', '-qm', 'Move tree under subdir');
    if (direction === 'strip') git(repoRoot, 'commit', '--allow-empty', '-qm', 'Diverge leader');
    git(repoRoot, 'config', 'merge.directoryRenames', 'false');
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '-s subtree');
    const incoming = direction === 'push' ? '' : 'subdir/';
    const destination = direction === 'push' ? 'subdir/' : '';
    await fixture.commitFile(worker.name, `${incoming}a-first.txt`, 'first\n');
    const sha = await fixture.commitFile(worker.name, `${incoming}z-last.bin`, 'last\n');
    const merger = join(repoRoot, '..', 'subtree-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const base = git(merger, 'rev-parse', 'HEAD');
    writeFileSync(join(merger, '.gitattributes'), 'z-last.bin filter=slow\n');
    writeFileSync(join(merger, `${destination}unrelated.txt`), 'keep before\n');
    git(merger, 'config', 'filter.slow.smudge',
      `cat; cp ${destination}a-first.txt observed && echo keep-during > unrelated-during.txt && sleep 5`);
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      // With directory renames disabled, the preview retains incoming names.
      // Supply that tree explicitly, including on Git without --write-tree.
      await runner.prepareCheckout(base, sha, sha);
      await expect(runner.git(merger, 'merge', '--no-ff', '--no-edit', sha)).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(readFileSync(join(merger, 'observed'), 'utf8')).toBe('first\n');
    expect(existsSync(join(merger, `${destination}a-first.txt`))).toBe(false);
    expect(readFileSync(join(merger, `${destination}unrelated.txt`), 'utf8')).toBe('keep before\n');
    expect(readFileSync(join(merger, 'unrelated-during.txt'), 'utf8')).toBe('keep-during\n');
    expect(git(merger, 'rev-parse', 'HEAD')).toBe(base);

    git(merger, 'config', 'filter.slow.smudge', 'cat');
    const retry = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
    try {
      await retry.git(merger, 'read-tree', 'HEAD');
      await retry.prepareCheckout(base, sha, sha);
      await retry.git(merger, 'merge', '--no-ff', '--no-edit', sha);
    } finally {
      await retry.dispose();
    }
    expect(readFileSync(join(merger, `${destination}a-first.txt`), 'utf8')).toBe('first\n');
    expect(readFileSync(join(merger, `${destination}z-last.bin`), 'utf8')).toBe('last\n');
    expect(ancestryStatus(sha)).toBe(0);
  }, 15000);

  it.skipIf(process.platform !== 'win32').each([true, false])('pins only Job-owned shallow locks before Windows shutdown (owned: %s)', async (owned) => {
    const dir = git(config.repoRoot, 'rev-parse', '--absolute-git-dir');
    const scratch = join(dir, 'windows-shallow-capture');
    mkdirSync(scratch);
    const lock = join(dir, 'shallow.lock');
    const marker = join(config.repoRoot, 'lock-ready');
    writeFileSync(join(config.repoRoot, 'lock-holder.cjs'), [
      "const fs = require('node:fs');",
      `const fd = fs.openSync(${JSON.stringify(lock)}, 'wx');`,
      "fs.writeSync(fd, 'owned lock contents');",
      `fs.writeFileSync(${JSON.stringify(marker)}, 'ready');`,
      'setInterval(() => fs.fstatSync(fd), 1000);',
    ].join('\n'));
    const foreign = owned ? undefined : spawn(process.execPath, ['lock-holder.cjs'], { cwd: config.repoRoot, stdio: 'ignore' });
    const host = startWindowsDrainGit(process.env);
    let result: Promise<unknown> | undefined;
    try {
      result = host.run(config.repoRoot, ['-c', owned ? 'alias.block=!node lock-holder.cjs' : 'alias.block=!touch host-ready && sleep 30', 'block'], undefined, scratch)
        .catch(error => error);
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10000 });
      // For the foreign case, first ensure the host has received indexDir.
      if (!owned) await vi.waitFor(() => expect(existsSync(join(config.repoRoot, 'host-ready'))).toBe(true), { timeout: 10000 });
      await host.stop();
      await expect(result).resolves.toMatchObject({ message: 'Windows Git drain host exited' });
      const pin = join(scratch, 'shallow.lock');
      expect(existsSync(pin)).toBe(owned);
      expect(readFileSync(lock, 'utf8')).toBe('owned lock contents');
      if (owned) {
        expect(statSync(pin, { bigint: true }).ino).toBe(statSync(lock, { bigint: true }).ino);
      } else {
        expect(foreign?.exitCode).toBeNull();
      }
    } finally {
      foreign?.kill();
      await host.stop();
      await result;
    }
  }, 20000);

  it.skipIf(process.platform !== 'linux' && process.platform !== 'win32').each([false, true])('reclaims only owned nested shallow fetch locks (replacement: %s)', async replacement => {
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'commit', '--allow-empty', '-qm', 'second generation');
    const clone = join(repoRoot, '..', 'shallow');
    const merger = join(repoRoot, '..', 'shallow-merger');
    git(repoRoot, 'clone', '--depth=1', pathToFileURL(repoRoot).href, clone);
    git(clone, 'worktree', 'add', '--force', merger, leaderBranch);
    const hooks = join(clone, '.git/hooks');
    const lock = join(clone, '.git/shallow.lock');
    const blocker = join(hooks, 'block-pack');
    writeFileSync(blocker, '#!/bin/sh\ntouch "$0.ready"\nsleep 60\n', { mode: 0o755 });
    const hook = join(hooks, 'post-index-change');
    writeFileSync(hook, [
      '#!/bin/sh',
      `git fetch --deepen=1 --upload-pack="git -c uploadpack.packObjectsHook='${blocker.replaceAll('\\', '/')}' upload-pack" origin ${leaderBranch} &`,
      'fetch=$!',
      `while ! test -f "${blocker.replaceAll('\\', '/')}.ready"; do kill -0 "$fetch" || exit 1; sleep .01; done`,
      // Windows Job termination is already forced; Git Bash has no SIGSTOP.
      process.platform === 'win32' ? ':' : 'kill -STOP "$fetch"',
      'wait "$fetch"',
    ].join('\n'), { mode: 0o755 });
    const runner = createDrainGit(Date.now() + (process.platform === 'win32' ? 15000 : 2000), merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(blocker + '.ready')).toBe(true);
      expect(existsSync(lock)).toBe(true);
      const dir = git(merger, 'rev-parse', '--absolute-git-dir');
      const reservation = JSON.parse(readFileSync(join(dir, 'index.lock'), 'utf8')).name;
      const pinned = statSync(join(dir, reservation, 'shallow.lock'), { bigint: true });
      const owned = statSync(lock, { bigint: true });
      expect(pinned.ino).toBe(owned.ino);
      expect(pinned.dev).toBe(owned.dev);
      if (replacement) {
        unlinkSync(lock);
        writeFileSync(lock, 'other fetch');
      }
    } finally {
      await runner.dispose();
    }
    if (replacement) {
      expect(readFileSync(lock, 'utf8')).toBe('other fetch');
      return;
    }
    expect(existsSync(lock)).toBe(false);
    git(clone, 'fetch', '--deepen=1', 'origin', leaderBranch);
  }, 30000);

  it.skipIf(process.platform !== 'win32')('does not pin a foreign shallow lock read by a cancelled Windows hook', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'foreign-shallow-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const lock = join(repoRoot, '.git/shallow.lock');
    writeFileSync(lock, 'other fetch');
    const hook = installGitHook('post-index-change', [
      `exec 3<"${lock.replaceAll('\\', '/')}"`,
      'touch "$0.ready"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 15000, merger, `refs/heads/${leaderBranch}`);
    // The writable owner is outside the Job; its hook only holds a reader.
    const foreign = openSync(lock, 'r+');
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(hook + '.ready')).toBe(true);
      const dir = git(merger, 'rev-parse', '--absolute-git-dir');
      const reservation = JSON.parse(readFileSync(join(dir, 'index.lock'), 'utf8')).name;
      expect(existsSync(join(dir, reservation, 'shallow.lock'))).toBe(false);
    } finally {
      try { await runner.dispose(); } finally { closeSync(foreign); }
    }
    expect(readFileSync(lock, 'utf8')).toBe('other fetch');
  }, 30000);

  it('suppresses automatic maintenance in a fetch launched by a merge hook', async () => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    git(repoRoot, 'config', 'maintenance.auto', 'true');
    installGitHook('reference-transaction', 'cat >/dev/null');
    const hook = installGitHook('pre-merge-commit', 'GIT_TRACE2_EVENT="$0.trace" git fetch . HEAD');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    const commands = readFileSync(hook + '.trace', 'utf8').trim().split('\n')
      .map(line => JSON.parse(line).name);
    expect(commands).toContain('fetch');
    expect(commands).not.toContain('maintenance');
  });

  it('drains without fetching or starting automatic maintenance', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'incoming.txt', 'incoming\n');
    git(repoRoot, 'remote', 'add', 'origin', repoRoot);
    git(repoRoot, 'config', 'maintenance.auto', 'true');
    const trace = join(repoRoot, 'drain-trace.json').replaceAll('\\', '/');
    vi.stubEnv('GIT_TRACE2_EVENT', trace);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    const commands = readFileSync(trace, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line).name);
    expect(commands).toContain('merge');
    expect(commands).not.toContain('fetch');
    expect(commands).not.toContain('maintenance');
  });

  it('drains added paths exceeding the 1 MiB Git response limit', async () => {
    const { name, worktreePath } = fixture.workers[0];
    git(config.repoRoot, 'config', 'merge.stat', 'false');
    const handle = await start();
    await handle.registerWorker(name);
    for (let i = 0; i < 5000; i++) {
      writeFileSync(join(worktreePath, String(i).padStart(220, 'x')), '');
    }
    git(worktreePath, 'add', '.');
    git(worktreePath, 'commit', '-qm', 'Add long paths');
    const sha = git(worktreePath, 'rev-parse', 'HEAD');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  }, 30000);

  it('preserves the configured hooks directory for read-only aliases during drain', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(config.repoRoot, 'config', 'alias.hooks', 'config --get core.hooksPath');
    git(config.repoRoot, 'config', 'alias.shellhooks', '!git config --get core.hooksPath');
    git(config.repoRoot, 'config', 'alias.optionhooks', '-c review.option=true config --get core.hooksPath');
    git(config.repoRoot, 'config', 'alias.emailhooks', '-c user.email=fixture@example.com config --get core.hooksPath');
    const hook = installGitHook('pre-merge-commit', [
      'git hooks > "$0.observed" || exit 1',
      '[ "$(cat "$0.observed")" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git optionhooks)" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git emailhooks)" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git shellhooks)" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git -c alias.directory=hooks directory)" -ef "$(dirname "$0")" ]',
    ].join('\n'));

    const result = await drain(handle);
    expect(readFileSync(hook + '.observed', 'utf8').trim()).toBe(git(config.repoRoot, 'config', 'core.hooksPath'));
    expect(result.unmerged).toEqual([]);
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each(['strict', 'foreign'])('honors the nested alias veto (%s) during drain', async (mode) => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    const target = mode === 'foreign' ? join(repoRoot, '..', 'foreign') : repoRoot;
    const ref = 'refs/heads/bookkeeping';
    const veto = [
      `[ "$1" = prepared ] && grep -q ' ${ref}$' || exit 0`,
      mode === 'strict' ? '[ "$(git config review.strict)" = true ] || exit 0' : '',
      'echo veto > "$VETO_FILE"',
      'exit 1',
    ].join('\n');
    vi.stubEnv('VETO_FILE', join(repoRoot, 'veto').replaceAll('\\', '/'));
    if (mode === 'foreign') {
      git(repoRoot, 'clone', '--local', repoRoot, target);
      vi.stubEnv('OTHER_DIR', join(target, '.git').replaceAll('\\', '/'));
      mkdirSync(join(target, '.git/hooks'), { recursive: true });
      writeFileSync(join(target, '.git/hooks/reference-transaction'), `#!/bin/sh\n${veto}\n`, { mode: 0o755 });
    }
    installGitHook('reference-transaction', mode === 'strict' ? veto : 'exit 0');
    const alias = mode === 'strict' ? '-c review.strict=true update-ref' : '!git --git-dir="$OTHER_DIR" update-ref';
    installGitHook('pre-merge-commit', `git -c 'alias.record=${alias}' record ${ref} HEAD || exit 1`);

    const result = await drain(handle);
    expect(existsSync(join(repoRoot, 'veto'))).toBe(true);
    expect(git(target, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
    expect(result.unmerged).toHaveLength(1);
    expect(ancestryStatus(sha)).toBe(1);
  });
});
