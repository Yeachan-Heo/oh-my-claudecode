// src/team/__tests__/auto-merge-restart.test.ts
//
// Integration tests for M6: restart recovery.
// Uses real git via git-fixture helper.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { git, useMergeFixture, withFailingGit } from './helpers/merge-fixture.js';
import { startMergeOrchestrator, recoverFromRestart } from '../merge-orchestrator.js';
import { atomicWriteJson } from '../fs-utils.js';
import { createWorkerWorktree } from '../git-worktree.js';
import { leaderInboxPath } from '../leader-inbox.js';

const stateWriteFailure = vi.hoisted(() => ({ fail: false }));
const refListFailure = vi.hoisted(() => ({ fail: false }));
const heldPinFailure = vi.hoisted(() => ({ fail: false }));
const leaderInboxFailure = vi.hoisted(() => ({ fail: false }));
vi.mock('../merge-tip-refs.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../merge-tip-refs.js')>();
  return {
    ...actual,
    loadMergedTips: (...args: Parameters<typeof actual.loadMergedTips>) => {
      if (refListFailure.fail) throw new Error('injected merged tip ref list failure');
      return actual.loadMergedTips(...args);
    },
    pinHeldWorker: (...args: Parameters<typeof actual.pinHeldWorker>) => {
      if (heldPinFailure.fail) {
        heldPinFailure.fail = false;
        throw new Error('injected held worker pin failure');
      }
      return actual.pinHeldWorker(...args);
    },
  };
});
vi.mock('../leader-inbox.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../leader-inbox.js')>();
  return {
    ...actual,
    appendToLeaderInbox: (...args: Parameters<typeof actual.appendToLeaderInbox>) => {
      if (leaderInboxFailure.fail) return Promise.reject(new Error('injected leader inbox write failure'));
      return actual.appendToLeaderInbox(...args);
    },
  };
});
import { mergedTipRef as mergedTipRefFor } from '../merge-tip-refs.js';
vi.mock('../fs-utils.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../fs-utils.js')>();
  return {
    ...actual,
    atomicWriteJson: (...args: Parameters<typeof actual.atomicWriteJson>) => {
      if (stateWriteFailure.fail && args[0].endsWith('auto-merge-state.json')) {
        throw new Error('injected auto-merge state write failure');
      }
      return actual.atomicWriteJson(...args);
    },
  };
});

describe('M6: restart recovery', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, events, commit, leaderPolicy, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;
  let persistedPath: string;

  beforeEach(() => {
    ({ fixture, config } = context);
    persistedPath = join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
  });

  afterEach(() => {
    stateWriteFailure.fail = false;
    refListFailure.fail = false;
    heldPinFailure.fail = false;
    leaderInboxFailure.fail = false;
  });

  function refHasFile(ref: string, path: string): boolean {
    return spawnSync('git', ['cat-file', '-e', `${ref}:${path}`], {
      cwd: fixture.repoRoot, stdio: 'pipe',
    }).status === 0;
  }

  function gitWithEnv(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      env: { ...process.env, ...env },
    }).trim();
  }

  function savedState() {
    return JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      lastShas: Record<string, string>;
    };
  }

  function leaderInbox(): string {
    const path = leaderInboxPath(config.teamName, config.cwd);
    return existsSync(path) ? readFileSync(path, 'utf-8') : '';
  }

  function withdrawnNoticeCount(): number {
    return leaderInbox().split('## Auto-merge held:').length - 1;
  }

  it('recreates a missing registered merger on detached HEAD after restart', async () => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    rmSync(merger, { recursive: true });

    await start();
    expect(git(merger, 'branch', '--show-current')).toBe('');
    expect(git(merger, 'rev-parse', 'HEAD')).toBe(fixture.getBranchSha(config.leaderBranch));
  });

  it('recoverFromRestart delivers orphan-rebase mailbox to affected worker', async () => {
    // Simulate an orphaned rebase state for worker-1 using the real gitdir
    // path. In a real git worktree `.git` remains a file.
    const rebaseDir = fixture.createRebaseState('worker-1');
    expect(readFileSync(join(fixture.workers[0].worktreePath, '.git'), 'utf-8')).toMatch(/^gitdir:/);
    expect(existsSync(join(fixture.workers[0].worktreePath, '.git', 'rebase-merge'))).toBe(false);
    expect(existsSync(rebaseDir)).toBe(true);

    const result = await recoverFromRestart(config);

    // Should detect the orphaned rebase
    expect(result.orphanedRebases).toContain('worker-1');

    // Worker-1 should have received a recovery message
    const workerInboxPath = join(
      fixture.repoRoot,
      '.omc', 'state', 'team', fixture.teamName,
      'workers', 'worker-1', 'inbox.md',
    );
    expect(existsSync(workerInboxPath)).toBe(true);
    const inboxContent = readFileSync(workerInboxPath, 'utf-8');
    expect(inboxContent).toContain('Runtime restart recovery');
    expect(inboxContent).toContain('mid-rebase');
  });

  it('leaves a standalone git am conflict out of rebase recovery', async () => {
    const incoming = await fixture.commitFile('worker-1', 'README.md', '# incoming patch\n');
    const worker = fixture.workers[1];
    await fixture.commitFile(worker.name, 'README.md', '# competing worker edit\n');
    const patch = execFileSync('git', ['format-patch', '-1', '--stdout', incoming], {
      cwd: config.repoRoot,
    });
    const apply = spawnSync('git', ['am', '-3'], { cwd: worker.worktreePath, input: patch, stdio: 'pipe' });
    expect(apply.status).toBeGreaterThan(0);
    const applyingPath = execFileSync('git', ['rev-parse', '--git-path', 'rebase-apply/applying'], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    }).trim();
    expect(existsSync(applyingPath)).toBe(true);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    })).toMatch(/^UU README\.md$/m);
    expect((await recoverFromRestart(config)).orphanedRebases).toEqual([]);
  });

  it('recoverFromRestart loads persisted SHA state and records recovery', async () => {
    const worker1Sha = fixture.getBranchSha(fixture.workers[0].branch);
    const worker2Sha = fixture.getBranchSha(fixture.workers[1].branch);

    atomicWriteJson(persistedPath, {
      lastShas: {
        'worker-1': worker1Sha,
        'worker-2': worker2Sha,
      },
    });

    const result = await recoverFromRestart(config);

    expect(result.persistedShasLoaded).toBe(2);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'restart_recovery' }));
  });

  it('falls back gracefully when persisted state file is absent', async () => {
    // No auto-merge-state.json exists — should not throw
    const result = await recoverFromRestart(config);
    expect(result.persistedShasLoaded).toBe(0);
    expect(result.orphanedRebases).toEqual([]);
  });

  it('reports the same conflicted worker commit before and after restarting', async () => {
    const initial = await start();
    await initial.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');
    writeFileSync(join(fixture.repoRoot, 'README.md'), '# leader edit\n');
    execFileSync('git', ['commit', '-m', 'Leader edit', '--', 'README.md'], {
      cwd: fixture.repoRoot, stdio: 'pipe',
    });

    const unmerged = [{ workerName: 'worker-1', reason: 'merge-conflict' }];
    expect(await drain(initial)).toEqual({ unmerged });
    expect(ancestryStatus(sha)).toBe(1);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8'))).toMatchObject({
      lastShas: { 'worker-1': sha },
    });

    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
    const restartedDrain = await drain(restarted);
    expect(fixture.getBranchSha(fixture.workers[0].branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(restartedDrain).toEqual({ unmerged });
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
  });

  it.each(['poll', 'drain', 'restart'])('uses the current leader merge attributes during %s', async (mode) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const initial = await start();
    await initial.registerWorker(worker.name);
    if (mode === 'restart') expect(await drain(initial)).toEqual({ unmerged: [] });

    const workerSha = await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    commit(repoRoot, 'README.md', '# leader edit\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.keepLeader.driver', 'true');
    git(repoRoot, 'config', '--file', policy, 'user.email', 'leader@example.com');
    const leaderSha = commit(repoRoot, '.gitattributes', 'README.md merge=keepLeader\n');
    expect(ancestryStatus(workerSha)).toBe(1);

    if (mode === 'restart') {
      const restarted = await start();
      await restarted.registerWorker(worker.name);
      expect(await drain(restarted)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
      expect(fixture.getBranchSha(leaderBranch)).toBe(leaderSha);
      expect(fixture.getBranchSha(worker.branch)).toBe(workerSha);
      expect(ancestryStatus(workerSha)).toBe(1);
      return;
    }

    if (mode === 'poll') {
      await initial.pollOnce();
      expect(ancestryStatus(workerSha)).toBe(0);
    }
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(ancestryStatus(workerSha)).toBe(0);
    expect(git(repoRoot, 'show', `${leaderBranch}:README.md`)).toBe('# leader edit');
    expect(git(repoRoot, 'log', '-1', '--format=%ce')).toBe('leader@example.com');
  });

  it.each(['current', 'stale'])('skips a repeated merge with a %s observation on disk', async (state) => {
    const initial = await start();
    await initial.registerWorker('worker-1');
    await initial.pollOnce();
    expect(events()).toEqual([]);
    const baseSha = fixture.getBranchSha(fixture.leaderBranch);

    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    await initial.registerWorker('worker-1');
    await initial.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    const mergedHead = fixture.getBranchSha(fixture.leaderBranch);
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);

    if (state === 'stale') {
      // Recreate the older disk view of a worker whose Git merge survived.
      atomicWriteJson(persistedPath, { lastShas: { 'worker-1': baseSha } });
    }
    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(mergedHead);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
  });

  it.each(['poll', 'drain'])('publishes additions, edits and deletions to the leader on %s', async mode => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '.git/info/exclude'), '/.omc/\n');
    const base = commit(repoRoot, 'remove.txt', 'obsolete');
    git(worker.worktreePath, 'merge', '--ff-only', base);
    const handle = await start();
    await handle.registerWorker(worker.name);
    git(worker.worktreePath, 'rm', 'remove.txt');
    writeFileSync(join(worker.worktreePath, 'README.md'), 'edited');
    git(worker.worktreePath, 'add', 'README.md');
    const sha = await fixture.commitFile(worker.name, 'added.txt', 'added');

    if (mode === 'poll') await handle.pollOnce();
    else expect(await drain(handle)).toEqual({ unmerged: [] });

    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'branch', '--show-current')).toBe(leaderBranch);
    expect(git(repoRoot, 'log', '-1', '--format=%P')).toBe(base + ' ' + sha);
    for (const [path, content] of [['README.md', 'edited'], ['added.txt', 'added']]) {
      expect(git(repoRoot, 'show', 'HEAD:' + path)).toBe(content);
      expect(git(repoRoot, 'show', ':' + path)).toBe(content);
      expect(readFileSync(join(repoRoot, path), 'utf8')).toBe(content);
    }
    expect(git(repoRoot, 'ls-tree', 'HEAD', 'remove.txt')).toBe('');
    expect(git(repoRoot, 'ls-files', 'remove.txt')).toBe('');
    expect(existsSync(join(repoRoot, 'remove.txt'))).toBe(false);
    expect(git(repoRoot, 'status', '--porcelain')).toBe('');
  });

  it.each(['both branches', 'worker only', 'leader only'])(
    'checks work made before registration when the fresh base is in %s',
    async (baseIn) => {
      const { repoRoot, teamName, leaderBranch } = config;
      const reset = fixture.getBranchSha(leaderBranch);
      const base = commit(repoRoot, 'leader-start.txt', 'leader work at worktree creation\n');
      const worker = createWorkerWorktree(teamName, 'worker-fresh', repoRoot, leaderBranch);
      expect(worker).toMatchObject({ created: true, baseCommit: base });
      if (baseIn === 'leader only') git(worker.path, 'reset', '--hard', reset);
      const sha = commit(worker.path, 'early-work.txt', 'worker work while the team starts\n');
      if (baseIn === 'worker only') git(repoRoot, 'reset', '--hard', reset);
      const leaderBeforePoll = fixture.getBranchSha(leaderBranch);

      const handle = await start();
      await handle.registerWorker(worker.workerName, worker.baseCommit);
      expect(ancestryStatus(sha)).toBe(1);
      await handle.pollOnce();

      if (baseIn === 'both branches') {
        expect(ancestryStatus(sha)).toBe(0);
        expect(await drain(handle)).toEqual({ unmerged: [] });
      } else {
        expect(await drain(handle)).toEqual({
          unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
        });
        expect(fixture.getBranchSha(leaderBranch)).toBe(leaderBeforePoll);
        expect(fixture.getBranchSha(worker.branch)).toBe(sha);
        expect(ancestryStatus(sha)).toBe(1);
      }
    },
  );

  it.each(['missing', 'stale', 'inherited'])(
    'reports a clean tip first seen at registration with %s state and keeps it on the worker',
    async (state) => {
      const base = fixture.getBranchSha(config.leaderBranch);
      const worker = fixture.workers[0];
      const sha = await fixture.commitFile(worker.name, 'worker.txt', 'unverified work\n');
      if (state === 'stale') atomicWriteJson(persistedPath, { lastShas: { [worker.name]: base } });
      if (state === 'inherited') {
        atomicWriteJson(persistedPath, {
          lastShas: { [worker.name]: sha },
          inheritedShas: { [worker.name]: sha },
        });
      }

      const handle = await start();
      await handle.registerWorker(worker.name);
      await handle.pollOnce();
      expect(await drain(handle)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
      expect(savedState().lastShas[worker.name]).toBe(sha);
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
      expect(ancestryStatus(sha)).toBe(1);
      expect(events().filter((event) => event.type === 'merge_attempted')).toEqual([]);
    },
  );

  it('resumes automatic merges on a legacy worktree after the tip is manually integrated', async () => {
    const [worker, other] = fixture.workers;
    const unknown = await fixture.commitFile(worker.name, 'legacy.txt', 'legacy work\n');
    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(other.name);
    const next = await fixture.commitFile(worker.name, 'next.txt', 'still based on unknown work\n');
    const otherSha = await fixture.commitFile(other.name, 'other.txt', 'known worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(unknown)).toBe(1);
    expect(ancestryStatus(next)).toBe(1);
    expect(ancestryStatus(otherSha)).toBe(0);
    expect(fixture.getBranchSha(worker.branch)).toBe(next);
    expect(events()).not.toContainEqual(expect.objectContaining({
      type: 'rebase_triggered', worker: worker.name,
    }));

    await handle.unregisterWorker(worker.name);
    await handle.registerWorker(worker.name);
    // Observe the integration without a change to the worker ref.
    git(config.repoRoot, 'reset', '--hard', config.leaderBranch);
    git(config.repoRoot, 'merge', '--no-edit', worker.branch);
    await handle.pollOnce();
    const verified = await fixture.commitFile(worker.name, 'verified.txt', 'new worker work\n');
    await handle.pollOnce();
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(verified)).toBe(0);
  });

  it('does not restore a previously accepted worker commit after a leader reset and restart', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'previously accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(savedState().lastShas[worker.name]).toBe(sha);

    git(config.repoRoot, 'reset', '--hard', reset);
    const restarted = await start();
    await restarted.registerWorker(worker.name);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events().filter((event) => event.type === 'merge_succeeded')).toHaveLength(1);
  });

  it('does not restore a previously accepted worker commit after a leader reset and restart with the worktree base', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'previously accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(savedState().lastShas[worker.name]).toBe(sha);

    git(config.repoRoot, 'reset', '--hard', reset);
    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events().filter((event) => event.type === 'merge_succeeded')).toHaveLength(1);
  });

  it.each(['before-stop', 'while-down'])('keeps a merged worker out after a leader reset %s and across two restarts', async (timing) => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'previously accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);

    if (timing === 'before-stop') {
      git(config.repoRoot, 'reset', '--hard', reset);
      expect(await drain(initial)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
    } else {
      expect(await drain(initial)).toEqual({ unmerged: [] });
      git(config.repoRoot, 'reset', '--hard', reset);
    }

    for (let restart = 0; restart < 2; restart += 1) {
      const restarted = await start();
      await restarted.registerWorker(worker.name, reset);
      await restarted.pollOnce();
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      expect(await drain(restarted)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
      expect(ancestryStatus(sha)).toBe(1);
    }
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
    expect(events().filter((event) => event.type === 'merge_succeeded')).toHaveLength(1);
  });

  it('keeps merged work out after a partial leader reset and a worker commit on top', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first accepted work\n');
    await initial.pollOnce();
    const afterFirstMerge = fixture.getBranchSha(config.leaderBranch);
    const second = await fixture.commitFile(worker.name, 'second.txt', 'second accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    expect(ancestryStatus(second)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    // Rewind only the second merge: the first worker commit stays in the leader.
    git(config.repoRoot, 'reset', '--hard', afterFirstMerge);
    expect(ancestryStatus(first, afterFirstMerge)).toBe(0);
    expect(ancestryStatus(second, afterFirstMerge)).toBe(1);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(afterFirstMerge);
    expect(fixture.getBranchSha(worker.branch)).toBe(second);
    expect(ancestryStatus(second)).toBe(1);
  });

  it('keeps merged work out after the worker adds commits on top and the leader resets', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'reset', '--hard', reset);
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'follow-up work\n');
    expect(ancestryStatus(merged, newer)).toBe(0);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(newer);
    expect(ancestryStatus(newer)).toBe(1);
  });

  it('keeps a post-merge-hook leader reset out after a restart with the worktree base', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'discarded.txt', 'withdrawn work\n');
    installGitHook('post-merge', [
      'if test "$(git symbolic-ref -q HEAD)" = "refs/heads/' + config.leaderBranch + '" && test ! -f "$0.merged"; then',
      '  git reset --hard ' + reset,
      'fi',
    ].join('\n'));

    await initial.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(await drain(initial)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('runs the leader hooks in the merge checkout when core.hooksPath is relative', async () => {
    const worker = fixture.workers[0];
    const hooks = join(config.repoRoot, '.githooks');
    const log = join(config.repoRoot, 'pre-merge-commit.log');
    mkdirSync(hooks);
    git(config.repoRoot, 'config', 'core.hooksPath', '.githooks');
    writeFileSync(join(hooks, 'pre-merge-commit'), ['#!/bin/sh', `pwd -P >> "${log}"`, 'exit 0', ''].join('\n'), { mode: 0o755 });
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf-8').trim().split('\n')).toContain(realpathSync(handle.getState().mergerWorktreePath));
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('writes the leader-blocked notice again after its first write failed', async () => {
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    writeFileSync(join(config.repoRoot, 'README.md'), '# leader edit in progress\n');
    await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');

    leaderInboxFailure.fail = true;
    await handle.pollOnce();
    leaderInboxFailure.fail = false;

    expect(leaderInbox()).not.toContain('## Auto-merge waiting');
    expect(events().filter((event) => event.type === 'leader_blocked')).toEqual([]);

    await handle.pollOnce();

    expect(leaderInbox()).toContain('## Auto-merge waiting');
    expect(events().filter((event) => event.type === 'leader_blocked')).toHaveLength(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'leader-blocked' }],
    });
  });

  it('tells the leader about a held worker whose registration could not finish', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'merged.txt', 'accepted work\n');
    await initial.pollOnce();
    expect(await drain(initial)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'reset', '--hard', reset);
    await fixture.commitFile(worker.name, 'newer.txt', 'follow-up work\n');

    const restarted = await start();
    heldPinFailure.fail = true;
    await restarted.registerWorker(worker.name, reset);
    expect(heldPinFailure.fail).toBe(false);
    expect(leaderInbox()).not.toContain('## Auto-merge held:');

    await restarted.pollOnce();

    expect(leaderInbox()).toContain('## Auto-merge held:');
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('resumes merging new worker work after the user brings merged commits back into the leader', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'accepted work\n');
    await initial.pollOnce();
    const mergedHead = fixture.getBranchSha(config.leaderBranch);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'reset', '--hard', reset);
    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);

    // The user restores the merged commits, then the worker commits more work.
    git(config.repoRoot, 'reset', '--hard', mergedHead);
    const next = await fixture.commitFile(worker.name, 'next.txt', 'new work\n');
    await restarted.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(ancestryStatus(next)).toBe(0);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(next)).toBe(0);
  });

  it('still attempts never-merged conflicting work after a restart with the worktree base', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    commit(config.repoRoot, 'README.md', '# leader edit\n');
    const leaderSha = fixture.getBranchSha(config.leaderBranch);
    expect(await drain(initial)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'merge-conflict' }],
    });

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'merge-conflict' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(2);
  });

  it('merges observed work after a restart when no merged tip is recorded', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const sha = await fixture.commitFile(worker.name, 'observed.txt', 'observed worker work\n');
    // State written with lastShas but no merged tip, including an older state file.
    atomicWriteJson(persistedPath, { lastShas: { [worker.name]: sha } });

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('merges observed work after a restart with state from an older version', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const sha = await fixture.commitFile(worker.name, 'observed.txt', 'observed worker work\n');
    atomicWriteJson(persistedPath, { lastShas: { [worker.name]: sha } });

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('does not crash on unreadable persisted state', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    rmSync(persistedPath, { force: true, recursive: true });
    mkdirSync(persistedPath);
    const sha = await fixture.commitFile(worker.name, 'work.txt', 'worker work\n');

    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each(['poll', 'drain', 'restart'])(
    'preserves worker work and a discarded leader prefix when reconciled by %s',
    async (route) => {
      const { repoRoot, leaderBranch, teamName } = config;
      const reset = fixture.getBranchSha(leaderBranch);
      const discarded = commit(repoRoot, 'discarded.txt', 'old leader work\n');
      const worker = createWorkerWorktree(teamName, 'worker-reset', repoRoot, leaderBranch);
      let handle = await start();
      await handle.registerWorker(worker.workerName);
      const sha = commit(worker.path, 'README.md', '# worker work\n');

      if (route === 'restart') {
        commit(repoRoot, 'README.md', '# competing leader work\n');
        expect(await drain(handle)).toEqual({
          unmerged: [{ workerName: worker.workerName, reason: 'merge-conflict' }],
        });
        expect(savedState().lastShas[worker.workerName]).toBe(sha);
      }
      git(repoRoot, 'reset', '--hard', reset);
      if (route === 'restart') {
        handle = await start();
        await handle.registerWorker(worker.workerName);
      }
      if (route === 'poll') await handle.pollOnce();

      expect(await drain(handle)).toEqual({
        unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
      });
      expect(fixture.getBranchSha(leaderBranch)).toBe(reset);
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      expect(ancestryStatus(discarded)).toBe(1);
      expect(ancestryStatus(sha)).toBe(1);
    },
  );

  function mergedTipRef(sha: string): string {
    return mergedTipRefFor(config.repoRoot, fixture.teamName, sha);
  }

  function mergedTipShas(): string[] {
    const prefix = mergedTipRef('');
    return git(config.repoRoot, 'for-each-ref', '--format=%(refname)', prefix)
      .split('\n')
      .map((line) => line.trim())
      .filter((ref) => ref.startsWith(prefix))
      .map((ref) => ref.slice(prefix.length))
      .filter((sha) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha));
  }

  function writeMissingMergedTipRef(sha: string): string {
    const ref = mergedTipRef(sha);
    const gitPath = git(config.repoRoot, 'rev-parse', '--git-path', ref);
    const path = isAbsolute(gitPath) ? gitPath : join(config.repoRoot, gitPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${sha}\n`);
    return path;
  }

  function mergedTipLockPath(sha: string): string {
    const ref = mergedTipRef(sha);
    const gitPath = git(config.repoRoot, 'rev-parse', '--git-path', ref);
    const path = isAbsolute(gitPath) ? gitPath : join(config.repoRoot, gitPath);
    mkdirSync(dirname(path), { recursive: true });
    return `${path}.lock`;
  }

  function stalePendingMerge(sha: string, message: string): string {
    const reset = fixture.getBranchSha(config.leaderBranch);
    const tree = git(config.repoRoot, 'merge-tree', '--write-tree', config.leaderBranch, fixture.workers[0]!.branch)
      .split('\n')[0]!.trim();
    return git(config.repoRoot, 'commit-tree', tree, '-p', reset, '-p', sha, '-m', message);
  }

  // Git keeps objects reachable from each worktree's HEAD and reflog. The merger stays detached at the leader
  // commit it checked out, and a merge moves it to the leader before merging; the prune starts from that state.
  function pruneSuperseded(repoRoot: string, leaderSha: string): void {
    const worktrees = git(repoRoot, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length));
    for (const path of worktrees) {
      git(path, 'reflog', 'expire', '--expire=all', '--all');
      if (/[\\/]merger$/.test(path)) git(path, 'checkout', '--detach', leaderSha);
    }
    git(repoRoot, 'gc', '--prune=now');
  }

  it('does not infer an inherited base after an actual Git prune', async () => {
    const { repoRoot, leaderBranch, teamName } = config;
    const reset = fixture.getBranchSha(leaderBranch);
    const discarded = commit(repoRoot, 'discarded.txt', 'old leader work\n');
    const creation = commit(repoRoot, 'later.txt', 'later leader work\n');
    const worker = createWorkerWorktree(teamName, 'worker-rewound', repoRoot, leaderBranch);
    expect(worker.baseCommit).toBe(creation);
    const initial = await start();
    await initial.registerWorker(worker.workerName);
    git(worker.path, 'reset', '--hard', discarded);
    await initial.pollOnce();
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(savedState().lastShas[worker.workerName]).toBe(discarded);

    git(repoRoot, 'reset', '--hard', reset);
    pruneSuperseded(repoRoot, reset);
    expect(spawnSync('git', ['cat-file', '-e', creation], { cwd: repoRoot, stdio: 'pipe' }).status)
      .toBeGreaterThan(0);
    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(discarded);
    expect(ancestryStatus(discarded)).toBe(1);
  });

  async function pauseFanout(backend: string) {
    const worker = fixture.workers[1];
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'config', 'rebase.backend', backend);
    const handle = await start();
    await handle.registerWorker('worker-1');
    await handle.registerWorker(worker.name);

    const discarded = commit(repoRoot, 'discarded.txt', 'discarded leader work\n');
    const reset = await fixture.commitFile('worker-1', 'README.md', '# retained edit\n');
    const workerSha = await fixture.commitFile(worker.name, 'README.md', '# competing worker edit\n');
    await handle.pollOnce();
    const onto = fixture.getBranchSha(leaderBranch);
    expect(ancestryStatus(reset)).toBe(0);
    expect(ancestryStatus(discarded)).toBe(0);
    expect(git(worker.worktreePath, 'status', '--porcelain')).toMatch(/^UU README\.md$/m);
    const ontoPath = git(worker.worktreePath, 'rev-parse', '--git-path', 'rebase-' + backend + '/onto');
    expect(readFileSync(ontoPath, 'utf-8').trim()).toBe(onto);
    expect(existsSync(join(worker.worktreePath, '.hook-paused'))).toBe(true);
    return { handle, worker, reset, discarded, workerSha, onto };
  }

  it.each(['apply', 'merge'])('reports work in a recovered %s rebase even after the conflict disappears on leader',
    async (backend) => {
      const root = fixture.getBranchSha(config.leaderBranch);
      config = { ...config, serviceGeneration: 1, serviceAttemptId: 'before-restart' };
      const { handle, worker, onto, workerSha } = await pauseFanout(backend);
      await drain(handle);
      config = { ...config, serviceGeneration: 2, serviceAttemptId: 'after-restart' };
      const restarted = await start();
      if (backend === 'apply') rmSync(join(worker.worktreePath, '.hook-paused'));
      expect((await recoverFromRestart(config)).orphanedRebases).toContain(worker.name);
      git(config.repoRoot, 'reset', '--hard', root);

      await restarted.registerWorker(worker.name);
      await restarted.pollOnce();
      expect(await drain(restarted)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'rebase-in-progress' }],
      });
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(root);
      expect(fixture.getBranchSha(worker.branch)).toBe(workerSha);
      expect(ancestryStatus(workerSha)).toBe(1);
      expect(ancestryStatus(onto)).toBe(1);
      expect(git(worker.worktreePath, 'status', '--porcelain')).toMatch(/^UU README\.md$/m);
    },
  );

  it.each(['drain', 'poll'])('keeps a leader reset after skipping an apply rebase and running %s first',
    async (first) => {
      const { handle, worker, reset, discarded, onto } = await pauseFanout('apply');
      git(config.repoRoot, 'reset', '--hard', reset);
      git(worker.worktreePath, 'rebase', '--skip');
      expect(fixture.getBranchSha(worker.branch)).toBe(onto);
      if (first === 'poll') await handle.pollOnce();
      expect(await drain(handle)).toEqual({ unmerged: [] });

      expect(existsSync(join(worker.worktreePath, '.hook-paused'))).toBe(false);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
      expect(fixture.getBranchSha(worker.branch)).toBe(onto);
      expect(ancestryStatus(discarded)).toBe(1);
    },
  );

  it('merges work resolved on the verified fan-out target in the same service', async () => {
    const { handle, worker, onto } = await pauseFanout('apply');
    writeFileSync(join(worker.worktreePath, 'README.md'), '# resolved worker work\n');
    git(worker.worktreePath, 'add', '--', 'README.md');
    git(worker.worktreePath, '-c', 'core.editor=true', 'rebase', '--continue');
    const resolved = fixture.getBranchSha(worker.branch);
    expect(git(worker.worktreePath, 'rev-parse', 'HEAD^')).toBe(onto);
    expect(ancestryStatus(resolved)).toBe(1);

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(resolved)).toBe(0);
  });

  it('merges the worker tip rewritten by a clean fan-out rebase', async () => {
    const [first, second] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(first.name);
    await handle.registerWorker(second.name);
    const merged = await fixture.commitFile(first.name, 'first.txt', 'first worker work\n');
    const beforeRebase = await fixture.commitFile(second.name, 'second.txt', 'second worker work\n');

    await handle.pollOnce();
    const rebased = fixture.getBranchSha(second.branch);
    expect(rebased).not.toBe(beforeRebase);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(merged)).toBe(0);
    expect(ancestryStatus(rebased)).toBe(0);
    expect(ancestryStatus(beforeRebase)).toBe(1);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_succeeded', worker: second.name, data: expect.objectContaining({ targetSha: rebased }),
    }));
  });

  it('merges new work when GC prunes the superseded fan-out base', async () => {
    const [first, second] = fixture.workers;
    const { repoRoot, leaderBranch } = config;
    const reset = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(first.name);
    await handle.registerWorker(second.name);
    commit(repoRoot, 'discarded.txt', 'old leader work\n');
    await fixture.commitFile(first.name, 'first.txt', 'initial worker work\n');
    await handle.pollOnce();
    const inherited = fixture.getBranchSha(leaderBranch);
    expect(fixture.getBranchSha(second.branch)).toBe(inherited);
    await handle.unregisterWorker(first.name);

    git(repoRoot, 'reset', '--hard', reset);
    git(second.worktreePath, 'reset', '--hard', reset);
    await handle.pollOnce();
    expect(savedState().lastShas[second.name]).toBe(reset);
    pruneSuperseded(repoRoot, reset);
    expect(spawnSync('git', ['cat-file', '-e', inherited], { cwd: repoRoot, stdio: 'pipe' }).status)
      .toBeGreaterThan(0);

    const sha = await fixture.commitFile(second.name, 'second.txt', 'work above the confirmed reset\n');
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n'))
      .toEqual(['README.md', 'second.txt']);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('preserves the leader reset when the fan-out observation could not be saved', async () => {
    const receiver = fixture.workers[1];
    const handle = await start();
    await handle.registerWorker('worker-1');
    await handle.registerWorker(receiver.name);
    rmSync(persistedPath);
    mkdirSync(persistedPath);

    const discarded = commit(config.repoRoot, 'discarded.txt', 'discarded leader work\n');
    const reset = await fixture.commitFile('worker-1', 'worker.txt', 'retained worker work\n');
    await handle.pollOnce();
    const inherited = fixture.getBranchSha(config.leaderBranch);
    expect(fixture.getBranchSha(receiver.branch)).toBe(inherited);
    expect(ancestryStatus(discarded)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    rmSync(persistedPath, { recursive: true });
    git(config.repoRoot, 'reset', '--hard', reset);

    const restarted = await start();
    await restarted.registerWorker(receiver.name);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: receiver.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(receiver.branch)).toBe(inherited);
    expect(ancestryStatus(discarded)).toBe(1);
  });

  describe('lines of a withdrawn commit that another worker moved to a new place', () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n') + '\n';
    const part = '  const value = compute();\n  const next = value + 1;\n  log(next);\n';
    const fn = `function withdrawn() {\n${part}  return null;\n}\n`;

    /** The sender's commit is merged and reset away; the receiver starts from it and can move its lines to c.txt. */
    async function withdrawnFromSender(moved: boolean | string, beforeReset?: () => void) {
      const [sender, receiver] = fixture.workers;
      const { repoRoot } = config;
      commit(repoRoot, 'a.txt', lines);
      const reset = commit(repoRoot, 'c.txt', lines);
      git(sender.worktreePath, 'reset', '--hard', reset);
      git(receiver.worktreePath, 'reset', '--hard', reset);
      const handle = await start();
      await handle.registerWorker(sender.name);
      await handle.registerWorker(receiver.name);
      const work = commit(sender.worktreePath, 'a.txt', lines + fn);
      await handle.pollOnce();
      expect(ancestryStatus(work)).toBe(0);
      git(receiver.worktreePath, 'reset', '--hard', work);
      beforeReset?.();
      git(repoRoot, 'reset', '--hard', reset);
      await handle.pollOnce();
      let tip: string;
      if (moved) {
        writeFileSync(join(receiver.worktreePath, 'a.txt'), lines);
        writeFileSync(join(receiver.worktreePath, 'c.txt'), lines + (moved === true ? fn : moved));
        git(receiver.worktreePath, 'commit', '-qam', 'move the function');
        tip = fixture.getBranchSha(receiver.branch);
      } else tip = commit(receiver.worktreePath, 'new.txt', 'unrelated\n');
      await handle.pollOnce();
      expect(ancestryStatus(tip)).toBe(1);
      return { sender, receiver, handle, reset, work, tip };
    }
    const inLeader = (): boolean => ['a.txt', 'c.txt'].some((file) => (
      git(config.repoRoot, 'show', `${config.leaderBranch}:${file}`).includes('compute()')
    ));

    it.each([
      ['holds both workers while the sender keeps the commit', false, false, 1, 1],
      ['holds both workers while the sender keeps the commit and the receiver moved the lines', false, true, 1, 1],
      ['merges both workers after the sender reverted the commit, without its lines', true, false, 0, 0],
      ['holds the receiver that moved the lines after the sender reverted the commit', true, true, 0, 1],
      ['holds the receiver that moved a part of the lines after the sender reverted the commit', true, part, 0, 1],
    ])('%s', async (_name, reverts, moved, senderStatus, receiverStatus) => {
      const { sender, receiver, handle } = await withdrawnFromSender(moved);
      if (reverts) git(sender.worktreePath, 'revert', '--no-edit', 'HEAD');
      const senderTip = fixture.getBranchSha(sender.branch);
      await handle.pollOnce();
      await handle.pollOnce();
      expect(ancestryStatus(senderTip)).toBe(senderStatus);
      // The merger rebases a released receiver, so check its current branch.
      expect(ancestryStatus(fixture.getBranchSha(receiver.branch))).toBe(receiverStatus);
      expect(inLeader()).toBe(false);
      await drain(handle);
      expect(ancestryStatus(fixture.getBranchSha(receiver.branch))).toBe(receiverStatus);
      expect(refHasFile(config.leaderBranch, 'new.txt')).toBe(receiverStatus === 0);
      expect(inLeader()).toBe(false);
    });

    it.each([
      ['removes the moved lines', false],
      ['still has them when the leader restores the commit', true],
    ])('keeps holding the receiver after a restart and merges it once it %s', async (_name, restored) => {
      const { sender, receiver, handle: first, work, tip } = await withdrawnFromSender(true);
      await first.unregisterWorker(receiver.name);
      git(sender.worktreePath, 'revert', '--no-edit', 'HEAD');
      await first.pollOnce();
      expect(ancestryStatus(work)).toBe(0);
      await first.drainAndStop({ handOff: true });

      const handle = await start();
      await handle.registerWorker(sender.name);
      await handle.registerWorker(receiver.name);
      await handle.pollOnce();
      expect(ancestryStatus(tip)).toBe(1);
      expect(inLeader()).toBe(false);

      // Copying the moved lines to new commits does not release it.
      git(receiver.worktreePath, 'rebase', '-q', config.leaderBranch);
      await handle.pollOnce();
      expect(ancestryStatus(fixture.getBranchSha(receiver.branch))).toBe(1);

      if (restored) git(config.repoRoot, 'cherry-pick', work);
      else commit(receiver.worktreePath, 'c.txt', lines);
      const newer = await fixture.commitFile(receiver.name, 'newer.txt', 'newer work\n');
      await handle.pollOnce();
      await handle.pollOnce();
      expect(ancestryStatus(newer)).toBe(0);
      expect(inLeader()).toBe(restored);
      expect(await drain(handle)).toEqual({ unmerged: [] });
    });

    it.each([
      ['', false, false],
      [' after it was rebased', true, false],
      [' after it was rebased and the orchestrator restarted', true, true],
    ])('merges work that only shares a common line with the withdrawn commit%s', async (_name, rebased, restarted) => {
      const { sender, receiver, handle: first, reset } = await withdrawnFromSender(false);
      const own = 'function own() {\n  return null;\n}\n';
      commit(receiver.worktreePath, 'own.txt', own);
      await first.pollOnce();
      expect(ancestryStatus(fixture.getBranchSha(receiver.branch))).toBe(1);
      let handle = first;
      if (restarted) {
        await first.unregisterWorker(receiver.name);
        git(sender.worktreePath, 'revert', '--no-edit', 'HEAD');
        await first.pollOnce();
        git(receiver.worktreePath, 'rebase', '-q', config.leaderBranch);
        await first.drainAndStop({ handOff: true });
        handle = await start();
        await handle.registerWorker(sender.name, reset);
        await handle.registerWorker(receiver.name, reset);
      } else {
        git(sender.worktreePath, 'revert', '--no-edit', 'HEAD');
        await handle.pollOnce();
        if (rebased) git(receiver.worktreePath, 'rebase', '-q', config.leaderBranch);
      }
      await handle.pollOnce();
      await handle.pollOnce();
      expect(ancestryStatus(fixture.getBranchSha(receiver.branch))).toBe(0);
      expect(refHasFile(config.leaderBranch, 'own.txt')).toBe(true);
      expect(inLeader()).toBe(false);
      expect(await drain(handle)).toEqual({ unmerged: [] });
    });

    it.each([
      ['', false],
      [' and Git first refused to record the hold', true],
    ])('keeps holding a receiver that was rebased before the restart%s', async (_name, refused) => {
      const held = mergedTipRef(`held/${fixture.workers[1].name}`);
      const lock = join(config.repoRoot, '.git', `${held}.lock`);
      const { sender, receiver, handle: first, reset } = await withdrawnFromSender(true, () => {
        if (!refused) return;
        mkdirSync(dirname(lock), { recursive: true });
        writeFileSync(lock, '');
      });
      expect(git(config.repoRoot, 'for-each-ref', held) !== '').toBe(!refused);
      if (refused) rmSync(lock);
      git(sender.worktreePath, 'revert', '--no-edit', 'HEAD');
      await first.pollOnce();
      await first.pollOnce();
      expect(git(config.repoRoot, 'for-each-ref', held)).not.toBe('');
      git(receiver.worktreePath, 'rebase', '-q', config.leaderBranch);
      await first.drainAndStop({ handOff: true });

      // The runtime registers a worker with the commit its worktree was created from.
      const handle = await start();
      await handle.registerWorker(sender.name);
      await handle.registerWorker(receiver.name, reset);
      await handle.pollOnce();
      await handle.pollOnce();
      expect(ancestryStatus(fixture.getBranchSha(receiver.branch))).toBe(1);
      expect(inLeader()).toBe(false);

      commit(receiver.worktreePath, 'c.txt', lines);
      const newer = await fixture.commitFile(receiver.name, 'newer.txt', 'newer work\n');
      await handle.pollOnce();
      expect(ancestryStatus(newer)).toBe(0);
      expect(inLeader()).toBe(false);
      expect(git(config.repoRoot, 'for-each-ref', held)).toBe('');
      expect(await drain(handle)).toEqual({ unmerged: [] });
    });

    it('merges a worker that did not start from the withdrawn commit and writes the same line itself', async () => {
      const { sender, receiver, handle } = await withdrawnFromSender(false);
      git(sender.worktreePath, 'revert', '--no-edit', 'HEAD');
      await handle.pollOnce();
      await handle.pollOnce();
      git(receiver.worktreePath, 'reset', '--hard', config.leaderBranch);
      await handle.pollOnce();
      const own = commit(receiver.worktreePath, 'c.txt', lines + fn);
      await handle.pollOnce();
      expect(ancestryStatus(own)).toBe(0);
      await drain(handle);
    });
  });

  describe('a withdrawn commit with one line that the worker moved', () => {
    const flag = 'const withdrawnFlag = true;';
    const notes = 'first other line\nsecond other line\nthird other line\nfourth other line\n';

    /** The sender adds `line` to a.txt, the leader withdraws the commit, and the receiver has it and moves the line to c.txt. */
    async function moveLine(line: string, options: { known?: string; notes?: boolean; farLines?: boolean; dropNotes?: boolean; reverts?: boolean }) {
      const [sender, receiver] = fixture.workers;
      const { repoRoot } = config;
      const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';
      commit(repoRoot, 'a.txt', lines);
      commit(repoRoot, 'known.txt', 'function known() {\n  return null;\n}\n');
      if (options.known) commit(repoRoot, 'settings.txt', `${options.known}\n`);
      const reset = commit(repoRoot, 'c.txt', lines);
      git(sender.worktreePath, 'reset', '--hard', reset);
      git(receiver.worktreePath, 'reset', '--hard', reset);
      const handle = await start();
      await handle.registerWorker(sender.name, reset);
      await handle.registerWorker(receiver.name, reset);
      if (options.notes) {
        writeFileSync(join(sender.worktreePath, 'notes.txt'), notes);
        git(sender.worktreePath, 'add', 'notes.txt');
      }
      const top = options.farLines ? 'a new first line\na new second line\n' : '';
      const work = commit(sender.worktreePath, 'a.txt', `${top}${lines}${line}\n`);
      await handle.pollOnce();
      expect(ancestryStatus(work)).toBe(0);
      git(receiver.worktreePath, 'reset', '--hard', work);
      git(repoRoot, 'reset', '--hard', reset);
      await handle.pollOnce();
      writeFileSync(join(receiver.worktreePath, 'a.txt'), lines);
      writeFileSync(join(receiver.worktreePath, 'c.txt'), `${lines}${line}\n`);
      if (options.dropNotes) git(receiver.worktreePath, 'rm', '-q', 'notes.txt');
      git(receiver.worktreePath, 'commit', '-q', '-am', 'move the line');
      await handle.pollOnce();
      if (options.reverts) git(sender.worktreePath, 'revert', '--no-edit', work);
      await handle.pollOnce();
      await handle.pollOnce();
      const inLeader = ['a.txt', 'c.txt'].filter((file) => (
        git(repoRoot, 'show', `${config.leaderBranch}:${file}`).split('\n').includes(line)
      ));
      return { inLeader, unmerged: (await drain(handle)).unmerged.map(({ workerName }) => workerName), receiver };
    }

    it.each([
      ['alone', {}],
      ['alone, and the sender reverted it', { reverts: true }],
      ['with more lines in another file', { notes: true }],
      ['with more lines in another file that the worker removed', { notes: true, dropNotes: true }],
      ['with more lines in another file, and the sender reverted it', { notes: true, reverts: true }],
      ['with more lines in another file that the worker removed, and the sender reverted it', { notes: true, dropNotes: true, reverts: true }],
      ['with more lines elsewhere in the file, and the sender reverted it', { farLines: true, reverts: true }],
    ])('stays out of the leader when the commit added it %s', async (_name, options) => {
      const { inLeader, unmerged, receiver } = await moveLine(flag, options);
      expect(inLeader).toEqual([]);
      expect(unmerged).toContain(receiver.name);
    });

    it.each([
      ['a longer line contains it', 'maxRetries: 1', 'maxRetries: 10'],
      ['it has a NUL byte', 'maxRetries: 1\0', undefined],
      ['it has a NUL byte and a longer line contains it', 'maxRetries: 1\0', 'maxRetries: 1\0' + '0'],
    ])('stays out of the leader after the sender reverted it when %s', async (_name, line, known) => {
      const { inLeader, unmerged, receiver } = await moveLine(line, { known, reverts: true });
      expect(inLeader).toEqual([]);
      expect(unmerged).toContain(receiver.name);
      const events = readFileSync(
        join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'orchestrator-events.jsonl'), 'utf-8',
      );
      expect(events).not.toContain('git_check_failed');
    });

    it('does not hold the worker after the sender reverted it when the repository had the line before', async () => {
      const { inLeader, unmerged } = await moveLine('  return null;', { notes: true, dropNotes: true, reverts: true });
      expect(inLeader).toEqual(['c.txt']);
      expect(unmerged).toEqual([]);
    });
  });

  describe('a worker that reverted the withdrawn commit itself', () => {
    const withdrawn = 'function withdrawn() {\n  return null;\n}\n';
    const limits = ['const alphaLimit = 11;', 'const betaLimit = 22;', 'const gammaLimit = 33;', 'const deltaLimit = 44;'];
    const some = (count: number): string => `own start\n${limits.slice(0, count).join('\n')}\nown end\n`;

    it.each([
      ['merges its own work that shares no line with the commit', 'function own() {\n  return undefined;\n}\n', true, true],
      ['holds its own work that shares one line with the commit', 'function own() {\n  return null;\n}\n', true, false],
      ['holds the block of the commit in another file', withdrawn, true, false],
      ['holds one of four neighbouring lines in another file', some(1), true, false],
      ['holds two of four neighbouring lines in another file', some(2), true, false],
      ['holds one line of the commit when the worker only moved it, without a revert', 'function own() {\n  return null;\n}\n', false, false],
    ])('%s', async (_name, own, reverts, merged) => {
      const [sender, receiver] = fixture.workers;
      const { repoRoot } = config;
      const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';
      const reset = commit(repoRoot, 'a.txt', lines);
      for (const worker of [sender, receiver]) git(worker.worktreePath, 'reset', '--hard', reset);
      const handle = await start();
      await handle.registerWorker(sender.name, reset);
      await handle.registerWorker(receiver.name, reset);
      const work = commit(sender.worktreePath, 'a.txt', `${lines}${withdrawn}${lines}${limits.join('\n')}\n`);
      await handle.pollOnce();
      git(receiver.worktreePath, 'reset', '--hard', work);
      git(repoRoot, 'reset', '--hard', reset);
      await handle.pollOnce();
      if (reverts) git(receiver.worktreePath, 'revert', '--no-edit', work);
      else writeFileSync(join(receiver.worktreePath, 'a.txt'), lines);
      writeFileSync(join(receiver.worktreePath, 'own.txt'), own);
      git(receiver.worktreePath, 'add', '-A');
      git(receiver.worktreePath, 'commit', '-q', '-m', 'own work');
      await handle.pollOnce();
      await handle.pollOnce();
      expect(refHasFile(config.leaderBranch, 'own.txt')).toBe(merged);
      expect(git(repoRoot, 'show', `${config.leaderBranch}:a.txt`)).not.toContain('withdrawn');
      expect(git(repoRoot, 'grep', '-c', '', config.leaderBranch, '--', 'a.txt')).toBe(`${config.leaderBranch}:a.txt:20`);
      expect((await drain(handle)).unmerged.some(({ workerName }) => workerName === receiver.name)).toBe(!merged);
    });
  });

  it('reports a missing worker ref even when the saved observation is in the leader', async () => {
    const { repoRoot, teamName, leaderBranch } = config;
    const worker = createWorkerWorktree(teamName, 'worker-detached', repoRoot, leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    atomicWriteJson(persistedPath, { lastShas: { [worker.workerName]: base } });
    git(worker.path, 'checkout', '--detach');
    git(repoRoot, 'branch', '-D', worker.branch);

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
  });

  it('keeps a leader reset that happens during the merger checkout', async () => {
    const { repoRoot, teamName, leaderBranch } = config;
    const reset = fixture.getBranchSha(leaderBranch);
    const base = commit(repoRoot, 'discarded.txt', 'old leader work\n');
    const worker = createWorkerWorktree(teamName, 'worker-checkout-reset', repoRoot, leaderBranch);
    expect(worker.baseCommit).toBe(base);
    const handle = await start();
    await handle.registerWorker(worker.workerName);
    const sha = commit(worker.path, 'worker.txt', 'worker work\n');
    // Only a merger of an older version, which still has the leader's branch, is checked out again. That checkout runs this hook.
    git(handle.getState().mergerWorktreePath, 'symbolic-ref', 'HEAD', `refs/heads/${leaderBranch}`);
    installGitHook('post-checkout', [
      'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      'git -C "' + repoRoot + '" reset --hard ' + reset,
    ].join('\n'));

    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(base)).toBe(1);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each([
    { phase: 'pause marker', reason: 'worker-base-unknown' },
    { phase: 'apply rebase', reason: 'rebase-in-progress' },
  ])('holds worker work when a $phase starts during the merger checkout', async ({ phase, reason }) => {
    const [worker, other] = fixture.workers;
    const leader = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'README.md', '# pending worker edit\n');
    vi.stubEnv('OMC_TEST_CHECKOUT_WORKER_PATH', worker.worktreePath);
    // Only a merger of an older version, which still has the leader's branch, is checked out again and runs the hook.
    git(handle.getState().mergerWorktreePath, 'symbolic-ref', 'HEAD', `refs/heads/${config.leaderBranch}`);

    if (phase === 'pause marker') {
      installGitHook('post-checkout', ': > "$OMC_TEST_CHECKOUT_WORKER_PATH/.hook-paused"');
    } else {
      const onto = await fixture.commitFile(other.name, 'README.md', '# conflicting rebase target\n');
      installGitHook('post-checkout', [
        'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
        'git -c core.hooksPath="$0.no-hooks" -C "$OMC_TEST_CHECKOUT_WORKER_PATH" rebase --apply ' + onto,
      ].join('\n'));
    }

    const result = await drain(handle);
    if (phase === 'pause marker') {
      expect(existsSync(join(worker.worktreePath, '.hook-paused'))).toBe(true);
    } else {
      expect(git(worker.worktreePath, 'status', '--porcelain')).toMatch(/^UU README\.md$/m);
    }
    expect(result).toEqual({ unmerged: [{ workerName: worker.name, reason }] });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leader);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('fans out a legacy receiver after restart without losing its verified base', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const metadata = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', config.teamName, 'worktrees.json'), 'utf-8',
    )) as Array<{ workerName: string; baseCommit?: string }>;
    expect(metadata.find((w) => w.workerName === receiver.name)?.baseCommit).toBeUndefined();

    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    installGitHook('post-merge', [
      `if [ "$(git rev-parse refs/heads/${leaderBranch})" = "$(git rev-parse HEAD)" ]; then`,
      `  : > "${lock}"`,
      'fi',
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git commit -m "hook counter"',
    ].join('\n'));

    await handle.pollOnce();
    await drain(handle);
    rmSync(lock, { force: true });

    const restarted = await start();
    await restarted.registerWorker(receiver.name);
    await restarted.registerWorker(sender.name);
    await restarted.pollOnce();
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('1');
    expect(ancestryStatus(senderSha, receiver.branch)).toBe(0);
  });

  it('keeps a pending receiver base when a newer publication supersedes it', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    git(repoRoot, 'checkout', '--detach');
    const base = fixture.getBranchSha(leaderBranch);
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    const tree = git(repoRoot, 'merge-tree', '--write-tree', base, senderSha).split('\n')[0];
    const candidate = execFileSync('git', ['commit-tree', tree, '-p', base, '-p', senderSha, '-m', 'merge sender'], {
      cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    git(repoRoot, 'update-ref', `refs/heads/${leaderBranch}`, candidate, base);
    const senderSha2 = await fixture.commitFile(sender.name, 'sender2.txt', 'sender work 2\n');
    writeFileSync(join(receiver.worktreePath, '.hook-paused'), '');
    atomicWriteJson(persistedPath, {
      lastShas: { [receiver.name]: fixture.getBranchSha(receiver.branch), [sender.name]: senderSha2 },
      pendingFanOut: {
        instanceId: config.instanceId,
        leaderBranch,
        workers: {
          [sender.name]: {
            workerSha: senderSha,
            leaderSha: base,
            candidate,
            receiverBases: { [receiver.name]: base },
            checkoutRequired: false,
          },
        },
      },
    });

    const restarted = await start();
    await restarted.registerWorker(sender.name, base);
    await restarted.registerWorker(receiver.name);
    await restarted.pollOnce();
    rmSync(join(receiver.worktreePath, '.hook-paused'), { force: true });
    await restarted.pollOnce();
    await restarted.pollOnce();

    expect(ancestryStatus(senderSha2)).toBe(0);
    expect(ancestryStatus(senderSha, receiver.branch)).toBe(0);
    expect(ancestryStatus(senderSha2, receiver.branch)).toBe(0);
  });

  it('keeps a merge reversed by a post-merge hook pending through poll and drain', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'discarded.txt', 'worker work withdrawn from the leader\n');
    const hook = installGitHook('post-merge', [
      // Only the leader's worktree holds its branch; the detached merger must not run the reset.
      'if test "$(git symbolic-ref -q HEAD)" = "refs/heads/' + config.leaderBranch + '" && test ! -f "$0.merged"; then',
      '  git rev-parse HEAD > "$0.merged"',
      '  git reset --hard ' + reset,
      'fi',
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha, readFileSync(hook + '.merged', 'utf-8').trim())).toBe(0);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);

    await handle.pollOnce();
    const result = await drain(handle);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(result).toEqual({ unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }] });
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('merges new worker work when a persisted merged tip no longer exists', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    atomicWriteJson(persistedPath, { lastShas: {} });
    const missingRef = writeMissingMergedTipRef('a'.repeat(40));

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'worker work after the missing record\n');
    await restarted.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(existsSync(missingRef)).toBe(false);
    expect(mergedTipShas()).toEqual([sha]);
    expect(savedState()).not.toHaveProperty('mergedShas');
  });

  it('drops a merged tip pruned by Git garbage collection and keeps merging', async () => {
    const worker = fixture.workers[0];
    const { repoRoot, leaderBranch } = config;
    const reset = fixture.getBranchSha(leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name);
    const merged = await fixture.commitFile(worker.name, 'withdrawn.txt', 'withdrawn work\n');
    await initial.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(mergedTipShas()).toEqual([merged]);

    git(repoRoot, 'reset', '--hard', reset);
    git(worker.worktreePath, 'reset', '--hard', reset);
    // Delete the private ref first to simulate a recorded tip whose object is really gone.
    git(repoRoot, 'update-ref', '-d', mergedTipRef(merged));
    pruneSuperseded(repoRoot, reset);
    expect(spawnSync('git', ['cat-file', '-e', merged], { cwd: repoRoot, stdio: 'pipe' }).status)
      .toBeGreaterThan(0);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'new.txt', 'new work after the prune\n');
    await restarted.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(mergedTipShas()).toEqual([sha]);
  });

  it('keeps a worker withdrawn after it is rewound to an earlier merged tip', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    const second = await fixture.commitFile(worker.name, 'second.txt', 'second accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    // Rewind the leader past both merges, then move the worker back to the earlier
    // merged tip and add new work on top.
    git(config.repoRoot, 'reset', '--hard', reset);
    git(worker.worktreePath, 'reset', '--hard', first);
    const rewound = commit(worker.worktreePath, 'rewound.txt', 'new work on the earlier merged tip\n');
    expect(git(config.repoRoot, 'merge-base', '--all', second, rewound)).toBe(first);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(rewound);
    expect(ancestryStatus(first)).toBe(1);
    expect(ancestryStatus(rewound)).toBe(1);
  });

  it('keeps an earlier merged tip out after Git prunes a later merged tip', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    const second = await fixture.commitFile(worker.name, 'second.txt', 'second accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(mergedTipShas()).toEqual([second]);

    // Rewind the leader past both merges and the worker to the earlier merged
    // tip plus new work, then let Git garbage collect the later merged tip.
    git(config.repoRoot, 'reset', '--hard', reset);
    git(worker.worktreePath, 'reset', '--hard', first);
    const rewound = commit(worker.worktreePath, 'rewound.txt', 'new work on the earlier merged tip\n');
    pruneSuperseded(config.repoRoot, reset);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(second))).toBe(second);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(rewound);
    expect(ancestryStatus(first)).toBe(1);
    expect(ancestryStatus(rewound)).toBe(1);
  });

  it('keeps an earlier merged tip out when a new tip ref cannot be created', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first accepted work\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(first))).toBe(first);
    const leaderAfterFirst = fixture.getBranchSha(config.leaderBranch);

    const second = await fixture.commitFile(worker.name, 'second.txt', 'second accepted work\n');
    // A ref below the new tip's path blocks creating its ref without disturbing the first one.
    git(config.repoRoot, 'update-ref', `${mergedTipRef(second)}/blocker`, first);
    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderAfterFirst);
    expect(ancestryStatus(second)).toBe(1);
    expect(mergedTipShas()).toEqual([first]);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(first))).toBe(first);

    git(config.repoRoot, 'reset', '--hard', reset);
    git(worker.worktreePath, 'reset', '--hard', first);
    const rewound = commit(worker.worktreePath, 'rewound.txt', 'new work on the earlier merged tip\n');
    pruneSuperseded(config.repoRoot, reset);
    expect(spawnSync('git', ['cat-file', '-e', second], { cwd: config.repoRoot, stdio: 'pipe' }).status)
      .toBeGreaterThan(0);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(rewound);
    expect(ancestryStatus(first)).toBe(1);
    expect(ancestryStatus(rewound)).toBe(1);
  });

  it('keeps a merged tip guarded after restart when the state write fails after the merge', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first accepted work\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    const leaderAfterFirst = fixture.getBranchSha(config.leaderBranch);

    const second = await fixture.commitFile(worker.name, 'second.txt', 'second accepted work\n');
    stateWriteFailure.fail = true;
    try {
      await handle.pollOnce();
    } finally {
      stateWriteFailure.fail = false;
    }
    expect(ancestryStatus(second)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(second))).toBe(second);
    expect(await drain(handle)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'reset', '--hard', leaderAfterFirst);
    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderAfterFirst);
    expect(ancestryStatus(second)).toBe(1);
  });

  it('refuses the merge while the merged tip ref is blocked and lands it once possible', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'blocked.txt', 'blocked work\n');
    git(config.repoRoot, 'update-ref', `${mergedTipRef(sha)}/blocker`, reset);
    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(ancestryStatus(sha)).toBe(1);
    expect(mergedTipShas()).toEqual([]);
    expect(events().some((event) => event.type === 'merge_succeeded')).toBe(false);

    git(config.repoRoot, 'update-ref', '-d', `${mergedTipRef(sha)}/blocker`);
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(sha))).toBe(sha);
    expect(mergedTipShas()).toEqual([sha]);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('keeps sequential T2 work out after a blocked ref, a reset to the T1 merge, and a restart', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const first = await fixture.commitFile(worker.name, 't1.txt', 'first accepted work\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    const leaderAfterFirst = fixture.getBranchSha(config.leaderBranch);

    const second = await fixture.commitFile(worker.name, 't2.txt', 'second accepted work\n');
    git(config.repoRoot, 'update-ref', `${mergedTipRef(second)}/blocker`, first);
    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderAfterFirst);
    expect(ancestryStatus(second)).toBe(1);

    git(config.repoRoot, 'reset', '--hard', leaderAfterFirst);
    await drain(handle);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderAfterFirst);
    expect(ancestryStatus(second)).toBe(1);
  });

  it('does not hold a worker as undone after a merge conflict and merges once it is solved', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const sha = await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    commit(config.repoRoot, 'README.md', '# leader edit\n');
    const leaderSha = fixture.getBranchSha(config.leaderBranch);
    expect(await handle.pollOnce()).toBeUndefined();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderSha);
    expect(mergedTipShas()).toEqual([]);
    expect(events().filter((event) => event.type === 'merge_conflict')).not.toHaveLength(0);

    // The worker resolves the conflict by merging the leader into its branch.
    const merge = spawnSync('git', ['merge', '--no-edit', config.leaderBranch], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    });
    expect(merge.status).toBeGreaterThan(0);
    writeFileSync(join(worker.worktreePath, 'README.md'), '# merged edit\n');
    git(worker.worktreePath, 'add', 'README.md');
    execFileSync('git', ['commit', '--no-edit'], {
      cwd: worker.worktreePath, encoding: 'utf-8', env: { ...process.env, GIT_EDITOR: 'true' },
    });
    const resolved = fixture.getBranchSha(worker.branch);
    expect(resolved).not.toBe(sha);

    await handle.pollOnce();
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(resolved)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(resolved))).toBe(resolved);
  });

  it('does not hold a worker as undone after a crash between the pending record and landing', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const sha = await fixture.commitFile(worker.name, 'crash.txt', 'unlanded work\n');
    const tree = git(config.repoRoot, 'merge-tree', '--write-tree', config.leaderBranch, worker.branch)
      .split('\n')[0]!.trim();
    const mergeCommit = git(config.repoRoot, 'commit-tree', tree, '-p', reset, '-p', sha, '-m', 'pending merge');
    // Simulate a crash after writing the pending record and before the leader moved.
    git(config.repoRoot, 'update-ref', mergedTipRef(sha), mergeCommit);

    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    await handle.pollOnce();
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(sha))).toBe(sha);
  });

  it('merges after startup could not delete an unlanded pending ref once the lock is gone', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const sha = await fixture.commitFile(worker.name, 'stale-start.txt', 'unlanded pending work\n');
    const staleMerge = stalePendingMerge(sha, 'startup stale pending merge');
    git(config.repoRoot, 'update-ref', mergedTipRef(sha), staleMerge);
    const lockPath = mergedTipLockPath(sha);
    writeFileSync(lockPath, '');

    const handle = await start();
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(sha))).toBe(staleMerge);
    unlinkSync(lockPath);
    await handle.registerWorker(worker.name, reset);
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(sha))).toBe(sha);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('merges after an in-process unlanded pending ref could not be removed until the lock is gone', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    const sha = await fixture.commitFile(worker.name, 'stale-live.txt', 'unlanded live pending work\n');
    const staleMerge = stalePendingMerge(sha, 'in-process stale pending merge');
    // Simulate a pending record left behind when dropPending() could not delete it.
    git(config.repoRoot, 'update-ref', mergedTipRef(sha), staleMerge);
    const lockPath = mergedTipLockPath(sha);
    writeFileSync(lockPath, '');

    await handle.registerWorker(worker.name, reset);
    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(sha))).toBe(staleMerge);
    unlinkSync(lockPath);
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(sha))).toBe(sha);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('fails closed at start when merged tip refs cannot be listed', async () => {
    refListFailure.fail = true;
    try {
      await expect(startMergeOrchestrator(config)).rejects.toThrow('injected merged tip ref list failure');
    } finally {
      refListFailure.fail = false;
    }
  });

  it('keeps merged tip refs private from branches, tags, and a normal push', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'private.txt', 'worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(merged))).toBe(merged);
    expect(git(config.repoRoot, 'branch', '--format=%(refname)')).not.toContain('refs/omc');
    expect(git(config.repoRoot, 'tag', '--list')).toBe('');

    const remote = join(config.repoRoot, '..', 'remote.git');
    git(config.repoRoot, 'init', '--bare', remote);
    git(config.repoRoot, 'remote', 'add', 'origin', remote);
    git(config.repoRoot, 'push', 'origin', fixture.leaderBranch);
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).not.toContain('refs/omc');

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(merged))).toBe(merged);
  });

  it('keeps an undone merged tip recorded when another worker merges unrelated work without a restart', async () => {
    const reset = fixture.getBranchSha(config.leaderBranch);
    const [first, second] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(first.name, reset);
    await handle.registerWorker(second.name, reset);

    const t1 = await fixture.commitFile(first.name, 't1.txt', 'first merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(t1)).toBe(0);
    // B receives T1 through the fan-out rebase, then advances its own branch on top of it.
    expect(fixture.getBranchSha(second.branch)).toBe(fixture.getBranchSha(config.leaderBranch));
    // Put A back on the reset base while the leader still contains T1 so it knows that base.
    git(first.worktreePath, 'reset', '--hard', reset);
    await handle.pollOnce();
    const b1 = await fixture.commitFile(second.name, 'b1.txt', 'second worker work on top of T1\n');
    expect(ancestryStatus(t1, b1)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    const t2 = await fixture.commitFile(first.name, 't2.txt', 'unrelated work after the reset\n');
    await handle.pollOnce();
    expect(ancestryStatus(t2)).toBe(0);
    expect(ancestryStatus(t1)).toBe(1);

    // Re-register B with the current base so only the forgotten T1 record can hold it out.
    await handle.unregisterWorker(second.name);
    await handle.registerWorker(second.name, reset);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).not.toBe(b1);
    expect(fixture.getBranchSha(second.branch)).toBe(b1);
    expect(ancestryStatus(b1)).toBe(1);
    expect(ancestryStatus(t1)).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: second.name, reason: 'worker-base-unknown' }],
    });
  });

  it('keeps an undone merged tip recorded when another worker merges unrelated work with a restart', async () => {
    const reset = fixture.getBranchSha(config.leaderBranch);
    const [first, second] = fixture.workers;
    const initial = await start();
    await initial.registerWorker(first.name, reset);
    await initial.registerWorker(second.name, reset);

    const t1 = await fixture.commitFile(first.name, 't1.txt', 'first merged work\n');
    await initial.pollOnce();
    expect(ancestryStatus(t1)).toBe(0);
    expect(fixture.getBranchSha(second.branch)).toBe(fixture.getBranchSha(config.leaderBranch));
    const b1 = await fixture.commitFile(second.name, 'b1.txt', 'second worker work on top of T1\n');
    expect(ancestryStatus(t1, b1)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    git(first.worktreePath, 'reset', '--hard', reset);
    await drain(initial);

    const restarted = await start();
    await restarted.registerWorker(first.name, reset);
    await restarted.registerWorker(second.name, reset);
    const t2 = await fixture.commitFile(first.name, 't2.txt', 'unrelated work after the reset\n');
    await restarted.pollOnce();

    expect(ancestryStatus(t2)).toBe(0);
    expect(fixture.getBranchSha(config.leaderBranch)).not.toBe(b1);
    expect(ancestryStatus(b1)).toBe(1);
    expect(ancestryStatus(t1)).toBe(1);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: second.name, reason: 'worker-base-unknown' }],
    });
  });

  it('keeps the recorded merged tips short across repeated fan-out merges', async () => {
    const reset = fixture.getBranchSha(config.leaderBranch);
    const [first, second] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(first.name, reset);
    await handle.registerWorker(second.name, reset);

    for (let round = 1; round <= 3; round += 1) {
      await fixture.commitFile(first.name, `first-${round}.txt`, `first round ${round}\n`);
      await handle.pollOnce();
      await fixture.commitFile(second.name, `second-${round}.txt`, `second round ${round}\n`);
      await handle.pollOnce();
      const tips = mergedTipShas();
      expect(Array.isArray(tips)).toBe(true);
      expect(tips.length).toBeLessThanOrEqual(1);
    }
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('keeps holding undone work that was copied back to the leader and reverted again', async () => {
    const worker = fixture.workers[0];
    const reset = commit(config.repoRoot, 'shared.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const undone = commit(worker.worktreePath, 'shared.txt', 'one\nWORKER\nthree\nfour\nfive\nsix\nseven\n');
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    git(config.repoRoot, 'cherry-pick', undone);
    git(config.repoRoot, 'revert', '--no-edit', 'HEAD');
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(1);
    expect(readFileSync(join(config.repoRoot, 'shared.txt'), 'utf-8')).not.toContain('WORKER');
  });

  it('keeps holding undone work when the leader reverts its copy and then renames the file', async () => {
    const worker = fixture.workers[0];
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    const text = (line14: string) => lines.map((line, index) => (index === 13 ? line14 : line)).join('\n') + '\n';
    const reset = commit(config.repoRoot, 'shared.txt', text('line 14'));
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const undone = commit(worker.worktreePath, 'shared.txt', text('WORKER'));
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    git(config.repoRoot, 'cherry-pick', undone);
    git(config.repoRoot, 'revert', '--no-edit', 'HEAD');
    git(config.repoRoot, 'mv', 'shared.txt', 'renamed.txt');
    git(config.repoRoot, 'commit', '-m', 'rename');
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(1);
    expect(readFileSync(join(config.repoRoot, 'renamed.txt'), 'utf-8')).not.toContain('WORKER');
  });

  /** Undone work whose copy the leader reverted. Lines are far enough apart that edits near line 14 only shift its context. */
  async function revertedCopy() {
    const worker = fixture.workers[0];
    const text = (edits: Record<number, string> = {}) => (
      Array.from({ length: 30 }, (_, index) => edits[index + 1] ?? `line ${index + 1}`).join('\n') + '\n'
    );
    const reset = commit(config.repoRoot, 'shared.txt', text());
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const undone = commit(worker.worktreePath, 'shared.txt', text({ 14: 'WORKER' }));
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    git(config.repoRoot, 'cherry-pick', undone);
    git(config.repoRoot, 'revert', '--no-edit', 'HEAD');
    return { worker, handle, text, undone };
  }

  it.each([['two lines away', 12], ['on the next line', 13]])(
    'keeps holding undone work after the leader reverts its copy, edits %s and the worker rebases',
    async (_name, line) => {
      const { worker, handle, text } = await revertedCopy();
      commit(config.repoRoot, 'shared.txt', text({ [line]: 'LEADER' }));
      const leaderTip = fixture.getBranchSha(config.leaderBranch);
      // The worker keeps its edit on top of the leader's, as a rebase with a resolved conflict does.
      git(worker.worktreePath, 'reset', '--hard', leaderTip);
      commit(worker.worktreePath, 'shared.txt', text({ [line]: 'LEADER', 14: 'WORKER' }));
      const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
      await handle.pollOnce();
      await handle.pollOnce();
      expect(ancestryStatus(newer)).toBe(1);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderTip);
    },
  );

  it.each([['as it is', false], ['after a rebase that shifts its context', true]])(
    'merges a worker that reverted the undone change itself, %s',
    async (_name, rebased) => {
      const { worker, handle, text, undone } = await revertedCopy();
      if (rebased) {
        commit(config.repoRoot, 'shared.txt', text({ 12: 'LEADER' }));
        git(worker.worktreePath, 'reset', '--hard', config.leaderBranch);
        git(worker.worktreePath, 'cherry-pick', undone);
      }
      git(worker.worktreePath, 'revert', '--no-edit', 'HEAD');
      const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
      await handle.pollOnce();
      expect(ancestryStatus(newer)).toBe(0);
      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:shared.txt`)).not.toContain('WORKER');
      expect(await drain(handle)).toEqual({ unmerged: [] });
    },
  );

  it.each([[true, 'holds undone work'], [false, 'merges a worker whose copy was kept']])(
    'with safe.bareRepository=explicit (reverted: %s) %s',
    async (reverted) => {
      const home = join(config.repoRoot, '..', 'home');
      mkdirSync(home);
      writeFileSync(join(home, '.gitconfig'), '[safe]\n\tbareRepository = explicit\n');
      for (const name of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
      const { worker, handle, undone } = await revertedCopy();
      if (!reverted) git(config.repoRoot, 'cherry-pick', undone);
      const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
      await handle.pollOnce();
      expect(ancestryStatus(newer)).toBe(reverted ? 1 : 0);
    },
  );

  it.each([[true, 'holds undone work'], [false, 'merges a worker whose copy was kept']])(
    'with a union merge driver (reverted: %s) %s',
    async (reverted) => {
      commit(config.repoRoot, '.gitattributes', 'shared.txt merge=union\n');
      const { worker, handle, text, undone } = await revertedCopy();
      if (!reverted) git(config.repoRoot, 'cherry-pick', undone);
      commit(config.repoRoot, 'shared.txt', text(reverted ? { 14: 'LEADER' } : { 2: 'LEADER', 14: 'WORKER' }));
      const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
      await handle.pollOnce();
      expect(ancestryStatus(newer)).toBe(reverted ? 1 : 0);
      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:shared.txt`).includes('WORKER')).toBe(!reverted);
    },
  );

  it.each([['on its old base', false], ['after a rebase', true]])(
    'merges a worker that reverted work the leader reset away, %s',
    async (_name, rebased) => {
      const worker = fixture.workers[0];
      const text = (edits: Record<number, string> = {}) => (
        Array.from({ length: 30 }, (_, index) => edits[index + 1] ?? `line ${index + 1}`).join('\n') + '\n'
      );
      const reset = commit(config.repoRoot, 'shared.txt', text());
      git(worker.worktreePath, 'reset', '--hard', reset);
      const handle = await start();
      await handle.registerWorker(worker.name, reset);
      const undone = commit(worker.worktreePath, 'shared.txt', text({ 14: 'WORKER' }));
      await handle.pollOnce();
      expect(ancestryStatus(undone)).toBe(0);
      git(config.repoRoot, 'reset', '--hard', reset);
      await handle.pollOnce();
      if (rebased) {
        commit(config.repoRoot, 'shared.txt', text({ 1: 'LEADER' }));
        git(worker.worktreePath, 'rebase', config.leaderBranch);
      } else {
        commit(config.repoRoot, 'leader.txt', 'leader work\n');
      }
      const held = await fixture.commitFile(worker.name, 'held.txt', 'held work\n');
      await handle.pollOnce();
      expect(ancestryStatus(held)).toBe(1);

      git(worker.worktreePath, 'revert', '--no-edit', 'HEAD~1');
      const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
      await handle.pollOnce();
      expect(ancestryStatus(newer)).toBe(0);
      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:shared.txt`)).not.toContain('WORKER');
      expect(await drain(handle)).toEqual({ unmerged: [] });
    },
  );

  it.each([
    ['an existing file', 'other.txt', true],
    ['a new file', 'new.txt', true],
    ['an existing file after the leader reset it away', 'other.txt', false],
  ])('keeps holding a worker that moved undone work to %s', async (_name, target, copied) => {
    const worker = fixture.workers[0];
    const code = 'export function withdrawn() {\n  return 1;\n}\n';
    commit(config.repoRoot, 'other.txt', 'other\n');
    const reset = commit(config.repoRoot, 'shared.txt', 'first\n');
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const undone = commit(worker.worktreePath, 'shared.txt', `first\n${code}`);
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    if (copied) {
      git(config.repoRoot, 'cherry-pick', undone);
      git(config.repoRoot, 'revert', '--no-edit', 'HEAD');
    }
    const leaderTip = fixture.getBranchSha(config.leaderBranch);
    writeFileSync(join(worker.worktreePath, 'shared.txt'), 'first\n');
    writeFileSync(join(worker.worktreePath, target), target === 'other.txt' ? `other\n${code}` : code);
    git(worker.worktreePath, 'add', '-A');
    git(worker.worktreePath, 'commit', '-qm', 'move the code');
    const moved = fixture.getBranchSha(worker.branch);
    await handle.pollOnce();
    expect(ancestryStatus(moved)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderTip);

    writeFileSync(join(worker.worktreePath, target), 'other\n');
    git(worker.worktreePath, 'add', '-A');
    git(worker.worktreePath, 'commit', '-qm', 'remove the moved code');
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(0);
    expect(() => git(config.repoRoot, 'grep', 'withdrawn', config.leaderBranch)).toThrow();
  });

  it('keeps holding a worker that reverted only a part of the undone work', async () => {
    const { worker, handle } = await revertedCopy();
    const partly = git(worker.worktreePath, 'show', 'HEAD:shared.txt').replace('WORKER', 'WORKER 2') + '\n';
    commit(worker.worktreePath, 'shared.txt', partly);
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(1);
  });

  it('merges a worker again after its undone work was copied back and the leader renamed the file', async () => {
    const worker = fixture.workers[0];
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    const text = (line14: string) => lines.map((line, index) => (index === 13 ? line14 : line)).join('\n') + '\n';
    const reset = commit(config.repoRoot, 'shared.txt', text('line 14'));
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const undone = commit(worker.worktreePath, 'shared.txt', text('WORKER'));
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    git(config.repoRoot, 'cherry-pick', undone);
    git(config.repoRoot, 'mv', 'shared.txt', 'renamed.txt');
    git(config.repoRoot, 'commit', '-m', 'rename');
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(0);
    expect(readFileSync(join(config.repoRoot, 'renamed.txt'), 'utf-8')).toContain('WORKER');
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('keeps holding undone work whose copy was removed by hand next to other leader edits', async () => {
    const worker = fixture.workers[0];
    const reset = commit(config.repoRoot, 'shared.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const undone = commit(worker.worktreePath, 'shared.txt', 'one\nWORKER\nthree\nfour\nfive\nsix\nseven\n');
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    git(config.repoRoot, 'cherry-pick', undone);
    commit(config.repoRoot, 'shared.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nLEADER\n');
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(1);
    expect(readFileSync(join(config.repoRoot, 'shared.txt'), 'utf-8')).not.toContain('WORKER');
  });

  it('merges a worker again after its undone work was copied back and the leader edited the file elsewhere', async () => {
    const worker = fixture.workers[0];
    const reset = commit(config.repoRoot, 'shared.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const undone = commit(worker.worktreePath, 'shared.txt', 'one\nWORKER\nthree\nfour\nfive\nsix\nseven\n');
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    git(config.repoRoot, 'cherry-pick', undone);
    commit(config.repoRoot, 'shared.txt', 'one\nWORKER\nthree\nfour\nfive\nsix\nLEADER\n');
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('merges a worker again when all of its undone commits were copied back, one of which reverts another', async () => {
    const worker = fixture.workers[0];
    const reset = commit(config.repoRoot, 'shared.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
    git(worker.worktreePath, 'reset', '--hard', reset);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const first = commit(worker.worktreePath, 'shared.txt', 'one\nWORKER\nthree\nfour\nfive\nsix\nseven\n');
    commit(worker.worktreePath, 'shared.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
    const last = commit(worker.worktreePath, 'other.txt', 'other work\n');
    await handle.pollOnce();
    expect(ancestryStatus(last)).toBe(0);
    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    git(config.repoRoot, 'cherry-pick', `${first}^..${last}`);
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(newer)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('tells the leader about undone work once the inbox can be written again', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    git(config.repoRoot, 'reset', '--hard', reset);

    // A directory in place of the inbox makes the write fail.
    const inboxPath = leaderInboxPath(config.teamName, config.cwd);
    rmSync(inboxPath, { force: true });
    mkdirSync(inboxPath, { recursive: true });
    const withdrawn = () => events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name);
    await handle.pollOnce();
    expect(withdrawn()).toHaveLength(0);

    rmSync(inboxPath, { recursive: true });
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);
    expect(withdrawn()).toHaveLength(1);
  });

  it('tells the leader once when a worker is held for undone work and not again for new commits', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();

    const inbox = leaderInbox();
    expect(withdrawnNoticeCount()).toBe(1);
    expect(inbox).toContain(worker.name);
    expect(inbox).toContain(worker.branch);
    expect(inbox).toContain(config.leaderBranch);
    expect(inbox).toContain('still contains commits');
    expect(inbox).toContain('undone on the leader');
    expect(inbox).toContain('not being merged');
    expect(inbox).toContain('restore the undone commits');
    expect(inbox).toContain('newer commits');
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name))
      .toHaveLength(1);

    await handle.pollOnce();
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work while held\n');
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name))
      .toHaveLength(1);
    expect(ancestryStatus(newer)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('resumes merging after the undone commits are restored on the leader', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    const mergedHead = fixture.getBranchSha(config.leaderBranch);

    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    git(config.repoRoot, 'reset', '--hard', mergedHead);
    const next = await fixture.commitFile(worker.name, 'next.txt', 'newer work\n');
    await handle.pollOnce();

    expect(ancestryStatus(merged)).toBe(0);
    expect(ancestryStatus(next)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(withdrawnNoticeCount()).toBe(1);
  });

  it('resumes merging after newer commits are moved onto the leader without the undone commits', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    await fixture.commitFile(worker.name, 'newer.txt', 'newer work on top\n');
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    git(worker.worktreePath, 'rebase', '--onto', reset, merged);
    const moved = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(merged, moved)).toBe(1);
    expect(ancestryStatus(moved)).toBe(1);
    await handle.pollOnce();

    expect(ancestryStatus(moved)).toBe(0);
    expect(ancestryStatus(merged)).toBe(1);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:newer.txt`)).toBe('newer work on top');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(withdrawnNoticeCount()).toBe(1);
  });

  it('tells the leader at registration when a worker is held and still audits it at shutdown', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await initial.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'reset', '--hard', reset);
    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(withdrawnNoticeCount()).toBe(1);
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name))
      .toHaveLength(1);

    await restarted.pollOnce();
    await restarted.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name))
      .toHaveLength(1);

    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(withdrawnNoticeCount()).toBe(1);
    expect(leaderInbox()).toContain('Teardown audit');
    const auditPath = join(
      config.repoRoot, '.omc', 'state', 'team', fixture.teamName, 'teardown-audit.jsonl',
    );
    expect(readFileSync(auditPath, 'utf-8')).toContain('"type":"unmerged_at_shutdown"');
    expect(ancestryStatus(merged)).toBe(1);
  });

  it('tells the leader when fan-out first finds a worker held for undone work', async () => {
    const reset = fixture.getBranchSha(config.leaderBranch);
    const [ready, held] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(ready.name, reset);
    await handle.registerWorker(held.name, reset);

    const merged = await fixture.commitFile(held.name, 'held.txt', 'held merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    git(ready.worktreePath, 'reset', '--hard', reset);
    await handle.pollOnce();

    git(config.repoRoot, 'reset', '--hard', reset);
    const other = await fixture.commitFile(ready.name, 'ready.txt', 'ready work after the reset\n');
    await handle.pollOnce();

    expect(ancestryStatus(other)).toBe(0);
    expect(ancestryStatus(merged)).toBe(1);
    expect(withdrawnNoticeCount()).toBe(1);
    expect(leaderInbox()).toContain(held.branch);
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === held.name))
      .toHaveLength(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: held.name, reason: 'worker-base-unknown' }],
    });
  });

  it('tells the leader when drain first finds a worker held for undone work and still audits it', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(withdrawnNoticeCount()).toBe(1);
    expect(leaderInbox()).toContain('Teardown audit');
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name))
      .toHaveLength(1);
    const auditPath = join(
      config.repoRoot, '.omc', 'state', 'team', fixture.teamName, 'teardown-audit.jsonl',
    );
    expect(readFileSync(auditPath, 'utf-8')).toContain('"type":"unmerged_at_shutdown"');
    expect(ancestryStatus(merged)).toBe(1);
  });

  it('repeats the withdrawn notice once per restart', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await initial.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    await initial.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);
    await drain(initial);

    const firstRestart = await start();
    await firstRestart.registerWorker(worker.name, reset);
    expect(withdrawnNoticeCount()).toBe(2);
    await firstRestart.pollOnce();
    expect(withdrawnNoticeCount()).toBe(2);
    await drain(firstRestart);

    const secondRestart = await start();
    await secondRestart.registerWorker(worker.name, reset);
    expect(withdrawnNoticeCount()).toBe(3);
    await secondRestart.pollOnce();
    expect(withdrawnNoticeCount()).toBe(3);
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name))
      .toHaveLength(3);
  });

  it('reports a worker again after it recovers from being held', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    const mergedHead = fixture.getBranchSha(config.leaderBranch);

    git(config.repoRoot, 'reset', '--hard', reset);
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    // Recovery: the leader has the merged commits again.
    git(config.repoRoot, 'reset', '--hard', mergedHead);
    await handle.pollOnce();
    // The same undone work happens again after the worker recovered.
    git(config.repoRoot, 'reset', '--hard', reset);
    await fixture.commitFile(worker.name, 'again.txt', 'new work while held again\n');
    await handle.pollOnce();

    expect(withdrawnNoticeCount()).toBe(2);
    expect(events().filter((event) => event.type === 'worker_withdrawn' && event.worker === worker.name))
      .toHaveLength(2);
  });

  it('keeps undone work out when the worker plain-rebases it onto the leader', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    const leaderWork = commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work on top\n');
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    // A plain rebase copies both commits onto the leader with new ids.
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    const rebasedHead = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(merged, rebasedHead)).toBe(1);
    expect(ancestryStatus(newer, rebasedHead)).toBe(1);

    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(ancestryStatus(rebasedHead)).toBe(1);
    expect(refHasFile(config.leaderBranch, 'merged.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'newer.txt')).toBe(false);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(refHasFile(config.leaderBranch, 'merged.txt')).toBe(false);
  });

  it('keeps plain-rebased undone work out after a restart', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await initial.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'reset', '--hard', reset);
    const leaderWork = commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(withdrawnNoticeCount()).toBe(1);
    await fixture.commitFile(worker.name, 'newer.txt', 'newer work on top\n');
    await restarted.pollOnce();

    git(worker.worktreePath, 'rebase', config.leaderBranch);
    const rebasedHead = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(merged, rebasedHead)).toBe(1);

    await restarted.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(ancestryStatus(rebasedHead)).toBe(1);
    expect(refHasFile(config.leaderBranch, 'merged.txt')).toBe(false);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(withdrawnNoticeCount()).toBe(1);
  });

  it('keeps undone work out after a plain rebase past a neighbouring line change', async () => {
    const worker = fixture.workers[0];
    const lines = Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join('');
    commit(config.repoRoot, 'lines.txt', lines);
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'lines.txt', lines.replace('line 4\n', 'worker line 4\n'));
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    const leaderWork = commit(config.repoRoot, 'lines.txt', lines.replace('line 6\n', 'leader line 6\n'));
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    git(worker.worktreePath, 'rebase', config.leaderBranch);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    const leaderFile = git(config.repoRoot, 'show', `${config.leaderBranch}:lines.txt`);
    expect(leaderFile).toContain('leader line 6');
    expect(leaderFile).not.toContain('worker line 4');
    const copy = fixture.getBranchSha(worker.branch);
    expect(leaderInbox()).toContain(`Commit ${copy} on`);
    expect(leaderInbox()).toContain(`makes the same edit as ${merged}`);
    await handle.pollOnce();
    expect(leaderInbox().split('makes the same edit as').length - 1).toBe(1);
    expect(leaderInbox()).toContain(`git merge ${worker.branch}`);
    expect(events().filter((event) => event.type === 'worker_base_rewritten')).toHaveLength(0);

    // The leader accepts the edit by hand, and automatic merging resumes.
    git(config.repoRoot, 'merge', '--no-edit', worker.branch);
    await handle.pollOnce();
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('tells the leader once when a rewritten leader leaves the worker on its old base', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');

    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');
    const amended = fixture.getBranchSha(config.leaderBranch);
    expect(amended).not.toBe(reset);
    const rebaseCommand = `git rebase --onto ${config.leaderBranch} ${reset} ${worker.branch}`;

    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(amended);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    expect(leaderInbox().split(rebaseCommand).length - 1).toBe(1);
    expect(events().filter((event) => event.type === 'worker_base_rewritten' && event.worker === worker.name))
      .toHaveLength(1);

    await handle.pollOnce();
    expect(leaderInbox().split(rebaseCommand).length - 1).toBe(1);
    expect(events().filter((event) => event.type === 'worker_base_rewritten' && event.worker === worker.name))
      .toHaveLength(1);

    git(worker.worktreePath, 'rebase', '--onto', config.leaderBranch, reset);
    await handle.pollOnce();
    // The worker was moved, but only the leader can tell which commits it dropped on purpose.
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    git(config.repoRoot, 'merge', '--no-edit', worker.branch);
    await handle.pollOnce();
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(true);
    expect(refHasFile(config.leaderBranch, 'leader-own.txt')).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('resumes merging without the dropped leader commit once the leader merges the moved worker', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');

    git(config.repoRoot, 'reset', '--hard', base);
    const leaderWork = commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    const rebaseCommand = `git rebase --onto ${config.leaderBranch} ${reset} ${worker.branch}`;
    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    expect(leaderInbox().split(rebaseCommand).length - 1).toBe(1);

    git(worker.worktreePath, 'rebase', '--onto', config.leaderBranch, reset);
    await handle.pollOnce();
    // The worker was moved, but only the leader can tell which commits it dropped on purpose.
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    git(config.repoRoot, 'merge', '--no-edit', worker.branch);
    await handle.pollOnce();
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(true);
    expect(refHasFile(config.leaderBranch, 'leader-own.txt')).toBe(false);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('does not copy a leader-dropped commit back when the worker plain-rebases onto the leader', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    commit(config.repoRoot, 'dropped.txt', 'dropped leader work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');

    git(config.repoRoot, 'reset', '--hard', base);
    const leaderWork = commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(refHasFile(config.leaderBranch, 'dropped.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('does not restore a worker edit when the leader makes the same edit in another section', async () => {
    const worker = fixture.workers[0];
    const sections = (first: string, second: string) => [
      '[first]',
      `retries: ${first}`,
      ...Array.from({ length: 8 }, (_, i) => `filler ${i + 1}`),
      '[second]',
      `retries: ${second}`,
      '',
    ].join('\n');
    commit(config.repoRoot, 'sections.ini', sections('1', '1'));
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'sections.ini', sections('2', '1'));
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    const leaderWork = commit(config.repoRoot, 'sections.ini', sections('1', '2'));
    await handle.pollOnce();

    git(worker.worktreePath, 'rebase', config.leaderBranch);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:sections.ini`)).toContain('[first]\nretries: 1\n');
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('does not bring a dropped leader commit back when a similar undone edit is restored', async () => {
    const [first, second] = fixture.workers;
    const filler = Array.from({ length: 8 }, (_, i) => `filler ${i + 1}\n`).join('');
    const sections = (one: number, two: number): string => `[first]\nretries: ${one}\n${filler}[second]\nretries: ${two}\n`;
    commit(config.repoRoot, 'sections.txt', sections(1, 1));
    const start0 = fixture.getBranchSha(config.leaderBranch);
    for (const worker of [first, second]) git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const undone = await fixture.commitFile(first.name, 'sections.txt', sections(3, 1));
    const dropped = commit(config.repoRoot, 'dropped.txt', 'dropped leader work\n');
    git(second.worktreePath, 'merge', '--ff-only', config.leaderBranch);

    const handle = await start();
    await handle.registerWorker(first.name, start0);
    await handle.pollOnce();
    expect(ancestryStatus(undone)).toBe(0);
    await handle.registerWorker(second.name, dropped);

    git(config.repoRoot, 'reset', '--hard', start0);
    commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    await fixture.commitFile(second.name, 'sections.txt', sections(1, 3));
    await handle.pollOnce();
    git(config.repoRoot, 'cherry-pick', undone);
    const restored = fixture.getBranchSha(config.leaderBranch);
    await handle.pollOnce();
    expect(refHasFile(config.leaderBranch, 'dropped.txt')).toBe(false);
    expect(ancestryStatus(restored, fixture.getBranchSha(config.leaderBranch))).toBe(0);
    expect((await drain(handle)).unmerged).toContainEqual({ workerName: second.name, reason: 'worker-base-unknown' });
  });

  it('tells the leader once when the leader amends its commit while the service is down', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');
    expect(fixture.getBranchSha(config.leaderBranch)).not.toBe(reset);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    const rebaseCommand = `git rebase --onto ${config.leaderBranch} ${reset} ${worker.branch}`;
    expect(leaderInbox().split(rebaseCommand).length - 1).toBe(1);
    await restarted.pollOnce();
    expect(leaderInbox().split(rebaseCommand).length - 1).toBe(1);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('does not repeat the rewrite notice after a restart while the worker is still held', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, reset);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');
    const rebaseCommand = `git rebase --onto ${config.leaderBranch} ${reset} ${worker.branch}`;
    const rewrittenEvents = () => events()
      .filter((event) => event.type === 'worker_base_rewritten' && event.worker === worker.name);

    const restarted = await start();
    await restarted.registerWorker(worker.name, reset);
    expect(leaderInbox().split(rebaseCommand).length - 1).toBe(1);
    expect(rewrittenEvents()).toHaveLength(1);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });

    const restartedAgain = await start();
    await restartedAgain.registerWorker(worker.name, reset);
    await restartedAgain.pollOnce();
    expect(leaderInbox().split(rebaseCommand).length - 1).toBe(1);
    expect(rewrittenEvents()).toHaveLength(1);
    expect(await drain(restartedAgain)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('does not repeat the rewrite notices of several held workers after a restart', async () => {
    const [first, second] = fixture.workers;
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    const reset = fixture.getBranchSha(config.leaderBranch);
    for (const worker of [first, second]) git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');
    for (const worker of [first, second]) await fixture.commitFile(worker.name, `${worker.name}.txt`, 'worker work\n');
    const notified = () => events().filter((event) => event.type === 'worker_base_rewritten').map((event) => event.worker);

    for (let owner = 0; owner < 3; owner += 1) {
      const handle = await start();
      for (const worker of [first, second]) await handle.registerWorker(worker.name, reset);
      await handle.pollOnce();
      expect(notified()).toEqual([first.name, second.name]);
      await drain(handle);
    }
  });

  it.each([false, true])('resumes merging when the worker commits right after the manual merge (restart: %s)', async (restart) => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    let handle = await start();
    await handle.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');
    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');
    git(worker.worktreePath, 'rebase', '--onto', config.leaderBranch, reset);
    await handle.pollOnce();
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);

    if (restart) await drain(handle);
    git(config.repoRoot, 'merge', '--no-edit', worker.branch);
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next worker work\n');
    if (restart) {
      handle = await start();
      await handle.registerWorker(worker.name, reset);
    }
    await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('resumes merging when the worker commits while the leader is still merging by hand', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');
    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');
    git(worker.worktreePath, 'rebase', '--onto', config.leaderBranch, reset);
    await handle.pollOnce();

    git(config.repoRoot, 'merge', '--no-ff', '--no-commit', worker.branch);
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next worker work\n');
    await handle.pollOnce();
    git(config.repoRoot, 'commit', '--no-edit');
    await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it.each([true, false])('keeps a leader commit out that the leader dropped before a restart (creation base known: %s)', async (known) => {
    const worker = fixture.workers[0];
    const created = fixture.getBranchSha(config.leaderBranch);
    commit(config.repoRoot, 'dropped.txt', 'dropped by the leader\n');
    const dropped = fixture.getBranchSha(config.leaderBranch);
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');
    git(config.repoRoot, 'reset', '--hard', created);
    commit(config.repoRoot, 'other.txt', 'other leader work\n');

    const handle = await start();
    await handle.registerWorker(worker.name, known ? created : undefined);
    await handle.pollOnce();
    expect(refHasFile(config.leaderBranch, 'dropped.txt')).toBe(false);
    const command = `git rebase --onto ${config.leaderBranch} ${dropped} ${worker.branch}`;
    expect(leaderInbox().split(command).length - 1).toBe(1);

    git(worker.worktreePath, 'rebase', '--onto', config.leaderBranch, dropped);
    git(config.repoRoot, 'merge', '--no-edit', worker.branch);
    await handle.pollOnce();
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(refHasFile(config.leaderBranch, 'dropped.txt')).toBe(false);
    expect(leaderInbox().split(command).length - 1).toBe(1);
  });

  it('sends the rewrite notice later when the leader inbox could not be written', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');
    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');

    const inboxPath = leaderInboxPath(config.teamName, config.cwd);
    rmSync(inboxPath, { force: true });
    mkdirSync(inboxPath); // a directory in its place makes every write fail
    await handle.pollOnce();
    expect(events().filter((event) => event.type === 'worker_base_rewritten')).toHaveLength(0);

    rmSync(inboxPath, { recursive: true });
    await handle.pollOnce();
    const command = `git rebase --onto ${config.leaderBranch} ${reset} ${worker.branch}`;
    expect(leaderInbox().split(command).length - 1).toBe(1);
    await handle.pollOnce();
    expect(leaderInbox().split(command).length - 1).toBe(1);
  });

  it('tells the leader about a worker that was idle at registration once it commits', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');

    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await handle.pollOnce();
    expect(events().filter((event) => event.type === 'worker_base_rewritten')).toHaveLength(0);

    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');
    await handle.pollOnce();
    expect(leaderInbox()).toContain(`git rebase --onto ${config.leaderBranch} ${base} ${worker.branch}`);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
  });

  it('sends no message for an idle merged worker after the leader rebases its work', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    commit(config.repoRoot, 'leader.txt', 'leader work\n');
    const merged = await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', base);
    commit(config.repoRoot, 'newer.txt', 'newer base\n');
    git(config.repoRoot, 'cherry-pick', merged);
    await handle.pollOnce();
    expect(events().filter((event) => event.type === 'worker_base_rewritten')).toHaveLength(0);
  });

  it('names the newest dropped leader commit after a restart with an older creation base', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const creationBase = fixture.getBranchSha(config.leaderBranch);
    const dropped = commit(config.repoRoot, 'dropped.txt', 'dropped leader work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');

    git(config.repoRoot, 'reset', '--hard', creationBase);
    git(config.repoRoot, 'commit', '--amend', '-m', 'leader own work, amended');
    const amended = fixture.getBranchSha(config.leaderBranch);

    const handle = await start();
    await handle.registerWorker(worker.name, creationBase);
    expect(leaderInbox()).toContain(`git rebase --onto ${config.leaderBranch} ${dropped} ${worker.branch}`);
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(amended);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('keeps a dropped part of an amended leader commit out when the worker plain-rebases', async () => {
    const worker = fixture.workers[0];
    writeFileSync(join(config.repoRoot, 'feature.txt'), 'feature\n');
    writeFileSync(join(config.repoRoot, 'dropped.txt'), 'dropped\n');
    git(config.repoRoot, 'add', 'feature.txt', 'dropped.txt');
    git(config.repoRoot, 'commit', '-m', 'leader adds two files');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, fixture.getBranchSha(config.leaderBranch));
    await fixture.commitFile(worker.name, 'worker.txt', 'worker work\n');

    git(config.repoRoot, 'rm', 'dropped.txt');
    git(config.repoRoot, 'commit', '--amend', '--no-edit');
    const amended = fixture.getBranchSha(config.leaderBranch);
    // The copy adds only the dropped file, so its patch id matches no earlier commit.
    git(worker.worktreePath, 'rebase', '-X', 'theirs', config.leaderBranch);
    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(amended);
    expect(refHasFile(config.leaderBranch, 'dropped.txt')).toBe(false);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('holds a second worker that carries only the copied undone commit', async () => {
    const [first, second] = fixture.workers;
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(first.name, reset);
    const merged = await fixture.commitFile(first.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    const leaderWork = commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    await handle.registerWorker(second.name, reset);

    git(first.worktreePath, 'rebase', config.leaderBranch);
    const copied = fixture.getBranchSha(first.branch);
    expect(ancestryStatus(merged, copied)).toBe(1);
    expect(ancestryStatus(copied)).toBe(1);

    // The second worker carries the copied commit itself, not the original id.
    git(second.worktreePath, 'reset', '--hard', copied);
    const secondNew = commit(second.worktreePath, 'second-newer.txt', 'second worker newer\n');
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(refHasFile(config.leaderBranch, 'merged.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'second-newer.txt')).toBe(false);
    expect(ancestryStatus(copied)).toBe(1);
    expect(ancestryStatus(secondNew)).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [
        { workerName: first.name, reason: 'worker-base-unknown' },
        { workerName: second.name, reason: 'worker-base-unknown' },
      ],
    });
  });

  it('treats a cherry-picked restore on the leader as restored', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    // Restore the undone change as a cherry-picked copy with a new id.
    git(config.repoRoot, 'cherry-pick', merged);
    const picked = git(config.repoRoot, 'rev-parse', 'HEAD');
    expect(picked).not.toBe(merged);
    expect(ancestryStatus(merged)).toBe(1);
    expect(refHasFile(config.leaderBranch, 'merged.txt')).toBe(true);

    const next = await fixture.commitFile(worker.name, 'next.txt', 'newer work\n');
    await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(withdrawnNoticeCount()).toBe(1);
  });

  it('releases a withdrawn sender after both sides are restored as patch-equivalent commits', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);
    const leaderSha = commit(repoRoot, 'leader.txt', 'leader work\n');
    // The dirty receiver keeps the sender's publication pending in pendingFanOut.
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits\n');
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(ancestryStatus(senderSha)).toBe(0);
    const persisted = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers: Record<string, { receiverBases?: Record<string, string> }> };
    };
    expect(persisted.pendingFanOut?.workers[sender.name]?.receiverBases).toHaveProperty(receiver.name);

    // The leader is reset while the dirty receiver keeps that publication pending.
    git(repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    // Advance the reset leader so the restored commits cannot reuse their old ids.
    commit(repoRoot, 'after-reset.txt', 'work after reset\n');
    // Restore both sides as copied commits with new ids.
    git(repoRoot, 'cherry-pick', leaderSha);
    git(repoRoot, 'cherry-pick', senderSha);
    expect(ancestryStatus(leaderSha)).toBe(1);
    expect(ancestryStatus(senderSha)).toBe(1);
    expect(refHasFile(leaderBranch, 'leader.txt')).toBe(true);
    expect(refHasFile(leaderBranch, 'sender.txt')).toBe(true);

    const next = await fixture.commitFile(sender.name, 'next.txt', 'next work\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(next)).toBe(0);
    expect(refHasFile(leaderBranch, 'next.txt')).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  async function withdrawnSenderWithCopiedCommits(commits: string[], leaderCommit: (repoRoot: string) => string) {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    git(sender.worktreePath, 'reset', '--hard', base);
    git(receiver.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);
    const leaderSha = leaderCommit(repoRoot);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits\n');
    const senderShas: string[] = [];
    for (const content of commits) {
      senderShas.push(commit(sender.worktreePath, 'shared.txt', content));
    }
    await handle.pollOnce();
    expect(ancestryStatus(senderShas[senderShas.length - 1]!)).toBe(0);
    git(repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    await handle.pollOnce();
    commit(repoRoot, 'after-reset.txt', 'work after reset\n');
    git(repoRoot, 'cherry-pick', leaderSha);
    for (const sha of senderShas) git(repoRoot, 'cherry-pick', sha);
    return { handle, sender, leaderBranch, base, senderShas };
  }

  it('releases a withdrawn sender when the leader copies both commits and the second rewrites the lines of the first', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, 'shared.txt'), 'one\ntwo\nthree\nfour\nfive\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-m', 'shared base');
    const { handle, sender } = await withdrawnSenderWithCopiedCommits(
      ['one\nWORKER\nthree\nfour\nfive\n', 'one\nFINAL\nthree\nfour\nfive\n'],
      (root) => commit(root, 'leader.txt', 'leader work\n'),
    );
    expect(refHasFile(leaderBranch, 'leader.txt')).toBe(true);
    const next = await fixture.commitFile(sender.name, 'next.txt', 'next work\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(next)).toBe(0);
    expect(refHasFile(leaderBranch, 'next.txt')).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('releases a withdrawn sender after the leader edits lines on top of a restored copy without undoing it', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, 'shared.txt'), 'one\ntwo\nthree\nfour\nfive\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-m', 'shared base');
    const { handle, sender } = await withdrawnSenderWithCopiedCommits(
      ['one\nWORKER\nthree\nfour\nfive\n'],
      (root) => commit(root, 'leader.txt', 'leader work\n'),
    );
    // The leader copied the work, then edited the restored line further without undoing it.
    commit(repoRoot, 'shared.txt', 'one\nWORKER plus leader\nthree\nfour\nfive\n');
    commit(sender.worktreePath, 'shared.txt', 'one\nWORKER plus leader\nthree\nfour\nfive\n');
    expect(refHasFile(leaderBranch, 'leader.txt')).toBe(true);
    const next = await fixture.commitFile(sender.name, 'next.txt', 'next work\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(next)).toBe(0);
    expect(refHasFile(leaderBranch, 'next.txt')).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  async function withdrawnSenderWithDirtyReceiver(secondCommit: boolean) {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);
    const leaderSha = commit(repoRoot, 'leader.txt', 'leader work\n');
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits\n');
    const firstSender = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    const senderSha = secondCommit
      ? await fixture.commitFile(sender.name, 'sender-2.txt', 'second sender work\n')
      : firstSender;
    await handle.pollOnce();
    expect(ancestryStatus(senderSha)).toBe(0);
    git(repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    await handle.pollOnce();
    return { handle, sender, base, leaderSha, firstSender, senderSha };
  }

  it.each([
    ['nothing is restored', false],
    ['only one of two sender commits is restored', true],
  ])('keeps a withdrawn sender out when %s', async (_label, partial) => {
    const { repoRoot, leaderBranch } = config;
    const { handle, sender, leaderSha, firstSender, senderSha } = await withdrawnSenderWithDirtyReceiver(partial);
    git(repoRoot, 'cherry-pick', leaderSha);
    if (partial) git(repoRoot, 'cherry-pick', firstSender);
    expect(refHasFile(leaderBranch, 'leader.txt')).toBe(true);
    expect(refHasFile(leaderBranch, 'sender-2.txt')).toBe(false);
    const restoredHead = fixture.getBranchSha(leaderBranch);
    const next = await fixture.commitFile(sender.name, 'next.txt', 'next work\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(restoredHead);
    expect(ancestryStatus(next)).toBe(1);
    expect(ancestryStatus(senderSha)).toBe(1);
    expect(refHasFile(leaderBranch, 'next.txt')).toBe(false);
  });

  it.each([false, true])('keeps a withdrawn sender out when the leader undoes the restored copies again (restart: %s)', async (restart) => {
    const { repoRoot, leaderBranch } = config;
    const setup = await withdrawnSenderWithDirtyReceiver(false);
    const { sender, base, leaderSha, senderSha } = setup;
    let { handle } = setup;
    commit(repoRoot, 'after-reset.txt', 'work after reset\n');
    git(repoRoot, 'cherry-pick', leaderSha);
    git(repoRoot, 'cherry-pick', senderSha);
    await handle.pollOnce();
    await handle.pollOnce();

    git(repoRoot, 'reset', '--hard', base);
    if (restart) {
      await drain(handle);
      handle = await start();
      await handle.registerWorker(sender.name, base);
    }
    const next = await fixture.commitFile(sender.name, 'next.txt', 'next work\n');
    for (let poll = 0; poll < 4; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(next)).toBe(1);
    expect(refHasFile(leaderBranch, 'sender.txt')).toBe(false);
    expect(refHasFile(leaderBranch, 'leader.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps the withdrawn fence when the patch-id read fails', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, sender, leaderSha, senderSha } = await withdrawnSenderWithDirtyReceiver(false);
    git(repoRoot, 'cherry-pick', leaderSha);
    git(repoRoot, 'cherry-pick', senderSha);
    const next = await fixture.commitFile(sender.name, 'next.txt', 'next work\n');

    await withFailingGit(repoRoot, 'patch-id', async () => {
      await handle.pollOnce();
    });
    expect(ancestryStatus(next)).toBe(1);
    expect(refHasFile(leaderBranch, 'next.txt')).toBe(false);

    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(next)).toBe(0);
    expect(refHasFile(leaderBranch, 'next.txt')).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('warns about plain rebase and resumes after dropping the undone commits with rebase --onto', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    const merged = await fixture.commitFile(worker.name, 'merged.txt', 'merged work\n');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    await fixture.commitFile(worker.name, 'newer.txt', 'newer work on top\n');
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    const inbox = leaderInbox();
    expect(inbox).toContain('plain `git rebase`');
    expect(inbox).toContain(`git rebase --onto ${config.leaderBranch} <last undone commit>`);
    expect(inbox).toContain(`restore it on \`${config.leaderBranch}\``);

    git(worker.worktreePath, 'rebase', config.leaderBranch);
    await handle.pollOnce();
    expect(refHasFile(config.leaderBranch, 'merged.txt')).toBe(false);

    const copiedUndone = git(
      worker.worktreePath,
      'rev-list', '--reverse', `${config.leaderBranch}..${fixture.getBranchSha(worker.branch)}`,
    ).split('\n')[0];
    expect(copiedUndone).toBeTruthy();
    git(worker.worktreePath, 'rebase', '--onto', config.leaderBranch, copiedUndone!);
    const moved = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(merged, moved)).toBe(1);
    await handle.pollOnce();

    expect(refHasFile(config.leaderBranch, 'merged.txt')).toBe(false);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:newer.txt`)).toBe('newer work on top');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(withdrawnNoticeCount()).toBe(1);
  });

  it('detects copied undone binary and renamed changes regardless of diff config', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    git(config.repoRoot, 'config', 'diff.external', 'true');
    git(config.repoRoot, 'config', 'diff.noprefix', 'true');
    git(config.repoRoot, 'config', 'diff.mnemonicPrefix', 'true');
    git(config.repoRoot, 'config', 'diff.renames', 'copies');
    git(config.repoRoot, 'config', 'diff.algorithm', 'histogram');
    git(config.repoRoot, 'config', 'diff.context', '10');
    git(config.repoRoot, 'config', 'color.ui', 'always');

    const handle = await start();
    await handle.registerWorker(worker.name, reset);
    git(worker.worktreePath, 'mv', 'README.md', 'DOC.md');
    writeFileSync(join(worker.worktreePath, 'blob.bin'), Buffer.from([0, 1, 2, 3, 255, 254]));
    git(worker.worktreePath, 'add', '-A');
    git(worker.worktreePath, 'commit', '-m', 'Rename readme and add binary');
    const merged = git(worker.worktreePath, 'rev-parse', 'HEAD');
    await handle.pollOnce();
    expect(ancestryStatus(merged)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    const leaderWork = commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    await fixture.commitFile(worker.name, 'newer.txt', 'newer work on top\n');
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    git(worker.worktreePath, 'rebase', config.leaderBranch);
    const rebasedHead = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(merged, rebasedHead)).toBe(1);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(refHasFile(config.leaderBranch, 'DOC.md')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'blob.bin')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'README.md')).toBe(true);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('keeps plain-rebased work undone from a recorded merge tip with an empty commit', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, reset);

    git(worker.worktreePath, 'checkout', '-b', 'side-work');
    commit(worker.worktreePath, 'side.txt', 'side work\n');
    git(worker.worktreePath, 'checkout', worker.branch);
    commit(worker.worktreePath, 'main.txt', 'main work\n');
    git(worker.worktreePath, 'commit', '--allow-empty', '-m', 'empty checkpoint');
    git(worker.worktreePath, 'merge', '--no-ff', 'side-work', '-m', 'merge side work');
    const mergedTip = git(worker.worktreePath, 'rev-parse', 'HEAD');
    await handle.pollOnce();
    expect(ancestryStatus(mergedTip)).toBe(0);

    git(config.repoRoot, 'reset', '--hard', reset);
    const leaderWork = commit(config.repoRoot, 'leader.txt', 'leader work after reset\n');
    await fixture.commitFile(worker.name, 'newer.txt', 'newer work on top\n');
    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    git(worker.worktreePath, 'rebase', config.leaderBranch);
    const rebasedHead = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(mergedTip, rebasedHead)).toBe(1);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leaderWork);
    expect(refHasFile(config.leaderBranch, 'side.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'main.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'newer.txt')).toBe(false);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('holds a worker that reset --soft onto the old base after taking a dropped leader commit', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker own work\n');

    commit(config.repoRoot, 'removed.txt', 'leader work later dropped\n');
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    git(worker.worktreePath, 'reset', '--soft', base);
    git(worker.worktreePath, 'commit', '-m', 'worker commit keeping removed.txt');
    const carried = fixture.getBranchSha(worker.branch);
    expect(refHasFile(worker.branch, 'removed.txt')).toBe(true);
    expect(ancestryStatus(carried)).toBe(1);

    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(refHasFile(config.leaderBranch, 'removed.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    expect(withdrawnNoticeCount()).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('holds a worker that reset --soft onto the old base without a commit of its own', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    commit(config.repoRoot, 'removed.txt', 'leader work later dropped\n');
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    git(worker.worktreePath, 'reset', '--soft', base);
    git(worker.worktreePath, 'commit', '-m', 'worker commit keeping removed.txt');
    expect(refHasFile(worker.branch, 'removed.txt')).toBe(true);

    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(refHasFile(config.leaderBranch, 'removed.txt')).toBe(false);
    expect(withdrawnNoticeCount()).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('holds a worker that rebased a dropped leader commit onto the old base with a new id', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    const dropped = commit(config.repoRoot, 'removed.txt', 'leader work later dropped\n');
    git(worker.worktreePath, 'reset', '--hard', dropped);
    gitWithEnv(worker.worktreePath, { GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' },
      'rebase', '--force-rebase', '--onto', base, base);
    const carried = fixture.getBranchSha(worker.branch);
    expect(carried).not.toBe(dropped);
    expect(refHasFile(worker.branch, 'removed.txt')).toBe(true);
    expect(ancestryStatus(carried)).toBe(1);

    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(refHasFile(config.leaderBranch, 'removed.txt')).toBe(false);
    expect(withdrawnNoticeCount()).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('holds a reset --soft worker carrying a dropped leader commit across a restart', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, base);
    expect(await drain(initial)).toEqual({ unmerged: [] });

    await fixture.commitFile(worker.name, 'worker.txt', 'worker own work\n');
    commit(config.repoRoot, 'removed.txt', 'leader work later dropped\n');
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    git(worker.worktreePath, 'reset', '--soft', base);
    git(worker.worktreePath, 'commit', '-m', 'worker commit keeping removed.txt');
    expect(refHasFile(worker.branch, 'removed.txt')).toBe(true);
    git(config.repoRoot, 'reset', '--hard', base);

    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    await restarted.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(refHasFile(config.leaderBranch, 'removed.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    expect(withdrawnNoticeCount()).toBe(1);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('keeps holding an established reset --soft worker after the leader reflog expires', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker own work\n');
    commit(config.repoRoot, 'removed.txt', 'leader work later dropped\n');
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    git(worker.worktreePath, 'reset', '--soft', base);
    git(worker.worktreePath, 'commit', '-m', 'worker commit keeping removed.txt');
    expect(refHasFile(worker.branch, 'removed.txt')).toBe(true);
    git(config.repoRoot, 'reset', '--hard', base);

    await initial.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);
    expect(await drain(initial)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });

    git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');

    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    await restarted.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(refHasFile(config.leaderBranch, 'removed.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    expect(withdrawnNoticeCount()).toBe(2);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });

  it('keeps holding a reset --soft worker when the dropped commit becomes reachable by its revert', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker own work\n');
    const dropped = commit(config.repoRoot, 'removed.txt', 'leader work later dropped\n');
    git(worker.worktreePath, 'rebase', config.leaderBranch);
    git(worker.worktreePath, 'reset', '--soft', base);
    git(worker.worktreePath, 'commit', '-m', 'worker commit keeping removed.txt');
    expect(refHasFile(worker.branch, 'removed.txt')).toBe(true);
    git(config.repoRoot, 'reset', '--hard', base);

    await handle.pollOnce();
    expect(withdrawnNoticeCount()).toBe(1);

    // The leader merges a branch with the dropped commit followed by its revert: the commit is reachable again,
    // but its change stays out of the leader.
    git(config.repoRoot, 'checkout', '-b', 'restore-removed', dropped);
    git(config.repoRoot, 'checkout', config.leaderBranch);
    git(config.repoRoot, 'merge', '--no-ff', 'restore-removed', '-m', 'merge dropped commit');
    git(config.repoRoot, 'revert', '--no-edit', dropped);
    expect(ancestryStatus(dropped)).toBe(0);
    expect(refHasFile(config.leaderBranch, 'removed.txt')).toBe(false);

    await handle.pollOnce();

    expect(withdrawnNoticeCount()).toBe(1);
    expect(refHasFile(config.leaderBranch, 'removed.txt')).toBe(false);
    expect(refHasFile(config.leaderBranch, 'worker.txt')).toBe(false);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
  });
});
