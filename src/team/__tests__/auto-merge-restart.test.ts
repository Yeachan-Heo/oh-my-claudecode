// src/team/__tests__/auto-merge-restart.test.ts
//
// Integration tests for M6: restart recovery.
// Uses real git via git-fixture helper.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { recoverFromRestart } from '../merge-orchestrator.js';
import { atomicWriteJson } from '../fs-utils.js';
import { createWorkerWorktree } from '../git-worktree.js';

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

  function savedState() {
    return JSON.parse(readFileSync(persistedPath, 'utf-8')) as { lastShas: Record<string, string> };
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
    // The merger's checkout runs this hook; the leader's worktree is the one that gets reset.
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
});
