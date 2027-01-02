// src/team/__tests__/merge-orchestrator-leader-worktree.test.ts
//
// Auto-merge into a leader that holds its branch in its own worktree.
// Uses real git via the git-fixture helper.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createGitFixture,
  orchestratorEventLogPath,
  readEventLog,
  type GitFixture,
} from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';
import { leaderInboxPath } from '../leader-inbox.js';
import { mergedTipRef } from '../merge-tip-refs.js';

describe('auto-merge into a leader worktree', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function statusPorcelain(cwd: string): string {
    return execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf-8', stdio: 'pipe' });
  }

  function isAncestorOfLeader(sha: string): boolean {
    return spawnSync('git', ['merge-base', '--is-ancestor', sha, `refs/heads/${fixture.leaderBranch}`], {
      cwd: config.repoRoot,
      stdio: 'pipe',
    }).status === 0;
  }

  function leaderInbox(): string {
    const path = leaderInboxPath(fixture.teamName, config.cwd);
    return existsSync(path) ? readFileSync(path, 'utf-8') : '';
  }

  async function start(): Promise<OrchestratorHandle> {
    active = await startMergeOrchestrator(config);
    return active;
  }

  async function drain(handle: OrchestratorHandle) {
    const result = await handle.drainAndStop();
    active = undefined;
    return result;
  }

  async function setup(keepLeaderBranchCheckedOut: boolean): Promise<void> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({
      workerCount: 1,
      teamName: `leader-wt-${randomUUID()}`,
      keepLeaderBranchCheckedOut,
    });
    const repoRoot = realpathSync(fixture.repoRoot);
    // Runtime state lives under .omc/ in the leader's repo; keep it out of the leader's status.
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    config = {
      teamName: fixture.teamName,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
    };
  }

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture.cleanup();
    }
  });

  it('keeps the merged worker file in the leader worktree and in later leader commits', async () => {
    await setup(true);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(statusPorcelain(config.repoRoot)).toBe('');
    expect(readFileSync(join(config.repoRoot, 'worker.txt'), 'utf-8')).toBe('worker result\n');
    expect(isAncestorOfLeader(workerSha)).toBe(true);

    writeFileSync(join(config.repoRoot, 'leader.txt'), 'leader work\n');
    git(config.repoRoot, 'add', 'leader.txt');
    git(config.repoRoot, 'commit', '-m', 'Leader work');

    expect(git(config.repoRoot, 'show', 'HEAD:worker.txt')).toBe('worker result');
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('refuses a merge that collides with the leader unsaved edit, moves nothing, and reports once', async () => {
    await setup(true);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const leaderBefore = git(config.repoRoot, 'rev-parse', 'HEAD');
    writeFileSync(join(config.repoRoot, 'README.md'), '# leader edit in progress\n');
    await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');

    await handle.pollOnce();
    await handle.pollOnce();

    expect(git(config.repoRoot, 'rev-parse', 'HEAD')).toBe(leaderBefore);
    expect(readFileSync(join(config.repoRoot, 'README.md'), 'utf-8')).toBe('# leader edit in progress\n');
    expect(statusPorcelain(config.repoRoot)).toBe(' M README.md\n');
    expect(leaderInbox().split('## Auto-merge waiting').length - 1).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }],
    });
  });

  it('restores the verified base when a leader edit blocks the merge and merges after the edit is removed', async () => {
    await setup(true);
    config.instanceId = randomUUID();
    const base = git(config.repoRoot, 'rev-parse', 'HEAD');
    const handle = await start();
    await handle.registerWorker('worker-1', base);
    writeFileSync(join(config.repoRoot, 'README.md'), '# leader edit in progress\n');
    const workerSha = await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');

    await handle.pollOnce();

    expect(git(config.repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(leaderInbox()).toContain('## Auto-merge waiting');
    const statePath = join(config.repoRoot, '.omc', 'state', 'team', fixture.teamName, 'auto-merge-state.json');
    expect((JSON.parse(readFileSync(statePath, 'utf-8')) as {
      verified?: { bases?: Record<string, string> };
    }).verified?.bases?.['worker-1']).toBe(base);

    git(config.repoRoot, 'checkout', '--', 'README.md');
    await handle.pollOnce();
    expect(isAncestorOfLeader(workerSha)).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('does not overwrite an ignored leader file with a tracked worker file of the same name', async () => {
    await setup(true);
    appendFileSync(join(config.repoRoot, git(config.repoRoot, 'rev-parse', '--git-path', 'info/exclude')), 'secret.env\n');
    writeFileSync(join(config.repoRoot, 'secret.env'), 'LEADER SECRET\n');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const leaderBefore = git(config.repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0];
    writeFileSync(join(worker.worktreePath, 'secret.env'), 'worker\n');
    git(worker.worktreePath, 'add', '-f', 'secret.env');
    git(worker.worktreePath, 'commit', '-m', 'Add secret');

    await handle.pollOnce();

    expect(readFileSync(join(config.repoRoot, 'secret.env'), 'utf-8')).toBe('LEADER SECRET\n');
    expect(git(config.repoRoot, 'rev-parse', 'HEAD')).toBe(leaderBefore);
    expect(leaderInbox()).toContain('## Auto-merge waiting');
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }],
    });
  });

  it('does not stash leader edits to make room for a merge', async () => {
    await setup(true);
    git(config.repoRoot, 'config', 'merge.autoStash', 'true');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const leaderBefore = git(config.repoRoot, 'rev-parse', 'HEAD');
    writeFileSync(join(config.repoRoot, 'README.md'), '# leader edit\n');
    await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');

    await handle.pollOnce();

    expect(git(config.repoRoot, 'rev-parse', 'HEAD')).toBe(leaderBefore);
    expect(readFileSync(join(config.repoRoot, 'README.md'), 'utf-8')).toBe('# leader edit\n');
    expect(git(config.repoRoot, 'stash', 'list')).toBe('');
    expect(leaderInbox()).toContain('## Auto-merge waiting');
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }],
    });
  });

  it('retries a blocked leader with a growing delay instead of on every cycle', async () => {
    await setup(true);
    config.pollIntervalMs = 1_000;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      writeFileSync(join(config.repoRoot, 'README.md'), '# leader edit in progress\n');
      const handle = await start();
      await handle.registerWorker('worker-1');
      await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');

      for (let tick = 0; tick < 10; tick++) {
        await vi.advanceTimersByTimeAsync(1_000);
        // Each poll writes its log with real I/O; let it finish before the next tick.
        await new Promise((resolve) => setTimeout(resolve, 150));
      }

      // Ticks 1, 2, 4 and 8 attempt the merge when none is skipped: each failure doubles the skip interval.
      // A tick can still be skipped while the previous poll is running, so the count is bounded, not exact.
      const attempts = readEventLog(orchestratorEventLogPath(config.repoRoot, fixture.teamName))
        .filter((event) => event.type === 'merge_attempted').length;
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(attempts).toBeLessThanOrEqual(4);
      expect(leaderInbox().split('## Auto-merge waiting').length - 1).toBe(1);
      expect(await drain(handle)).toEqual({
        unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to merge when several worktrees hold the leader branch and the repository does not', async () => {
    await setup(true);
    appendFileSync(join(config.repoRoot, git(config.repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.worktrees/\n');
    git(config.repoRoot, 'checkout', '-qb', 'other');
    const first = join(config.repoRoot, '.worktrees', 'first');
    const second = join(config.repoRoot, '.worktrees', 'second');
    git(config.repoRoot, 'worktree', 'add', '-q', '--force', first, fixture.leaderBranch);
    git(config.repoRoot, 'worktree', 'add', '-q', '--force', second, fixture.leaderBranch);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const leaderBefore = git(config.repoRoot, 'rev-parse', `refs/heads/${fixture.leaderBranch}`);
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(git(config.repoRoot, 'rev-parse', `refs/heads/${fixture.leaderBranch}`)).toBe(leaderBefore);
    expect(isAncestorOfLeader(workerSha)).toBe(false);
    expect(statusPorcelain(first)).toBe('');
    expect(statusPorcelain(second)).toBe('');
    expect(leaderInbox()).toContain('checked out in several worktrees');
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }],
    });
  });

  it('ignores a merger checkout left by an older build when it picks the leader worktree', async () => {
    await setup(true);
    git(config.repoRoot, 'checkout', '-qb', 'other');
    const oldMerger = join(config.repoRoot, '.omc', 'team', 'old-team', 'merger');
    git(config.repoRoot, 'worktree', 'add', '-q', '--force', oldMerger, fixture.leaderBranch);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(isAncestorOfLeader(workerSha)).toBe(true);
    // The leftover checkout is not ours. A fast-forward would have written worker.txt there.
    expect(existsSync(join(oldMerger, 'worker.txt'))).toBe(false);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('does not move the leader branch while the leader is in the middle of a rebase', async () => {
    await setup(true);
    const repo = config.repoRoot;
    writeFileSync(join(repo, 'x.txt'), 'base\n');
    git(repo, 'add', 'x.txt');
    git(repo, 'commit', '-m', 'Add x');
    git(repo, 'branch', 'onto');
    writeFileSync(join(repo, 'x.txt'), 'leader\n');
    git(repo, 'commit', '-am', 'Leader x');
    git(repo, 'checkout', '-q', 'onto');
    writeFileSync(join(repo, 'x.txt'), 'onto\n');
    git(repo, 'commit', '-am', 'Onto x');
    git(repo, 'checkout', '-q', fixture.leaderBranch);
    expect(spawnSync('git', ['rebase', 'onto'], { cwd: repo, stdio: 'pipe' }).status).not.toBe(0);
    expect(statusPorcelain(repo)).toMatch(/^UU x\.txt$/m);
    const leaderBefore = git(repo, 'rev-parse', `refs/heads/${fixture.leaderBranch}`);

    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(git(repo, 'rev-parse', `refs/heads/${fixture.leaderBranch}`)).toBe(leaderBefore);
    expect(leaderInbox()).toContain('is being rebased');
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }],
    });
  });

  it('applies the merge when the leader unsaved edit does not overlap it', async () => {
    await setup(true);
    writeFileSync(join(config.repoRoot, 'notes.txt'), 'notes\n');
    git(config.repoRoot, 'add', 'notes.txt');
    git(config.repoRoot, 'commit', '-m', 'Add notes');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    writeFileSync(join(config.repoRoot, 'notes.txt'), 'notes, edited\n');

    await handle.pollOnce();

    expect(isAncestorOfLeader(workerSha)).toBe(true);
    expect(readFileSync(join(config.repoRoot, 'worker.txt'), 'utf-8')).toBe('worker result\n');
    expect(readFileSync(join(config.repoRoot, 'notes.txt'), 'utf-8')).toBe('notes, edited\n');
    expect(statusPorcelain(config.repoRoot)).toBe(' M notes.txt\n');
    expect(leaderInbox()).not.toContain('## Auto-merge waiting');
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('moves the leader ref alone when no worktree has the leader branch checked out', async () => {
    await setup(false);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(isAncestorOfLeader(workerSha)).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('moves nothing when the merged tip ref is blocked while moving the leader ref alone', async () => {
    await setup(false);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const leaderBefore = git(config.repoRoot, 'rev-parse', `refs/heads/${fixture.leaderBranch}`);
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    git(config.repoRoot, 'update-ref', `${mergedTipRef(config.repoRoot, fixture.teamName, workerSha)}/blocker`, leaderBefore);

    await handle.pollOnce();
    expect(git(config.repoRoot, 'rev-parse', `refs/heads/${fixture.leaderBranch}`)).toBe(leaderBefore);
    expect(isAncestorOfLeader(workerSha)).toBe(false);

    git(config.repoRoot, 'update-ref', '-d', `${mergedTipRef(config.repoRoot, fixture.teamName, workerSha)}/blocker`);
    await handle.pollOnce();
    expect(isAncestorOfLeader(workerSha)).toBe(true);
    expect(git(config.repoRoot, 'rev-parse', mergedTipRef(config.repoRoot, fixture.teamName, workerSha))).toBe(workerSha);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });
});
