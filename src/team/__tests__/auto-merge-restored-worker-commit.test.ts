import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';

describe('a leader commit that was dropped together with restored worker work', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;

  beforeEach(async () => {
    process.env.OMC_RUNTIME_V2 = '1';
    fixture = await createGitFixture({ workerCount: 2 });
    config = {
      teamName: fixture.teamName, repoRoot: fixture.repoRoot, leaderBranch: fixture.leaderBranch, cwd: fixture.repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 15_000,
    };
    git(config.repoRoot, 'checkout', config.leaderBranch);
  });

  afterEach(async () => {
    await active?.drainAndStop();
    active = undefined;
    await fixture.cleanup();
  });

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

  function commit(cwd: string, path: string, content: string): string {
    writeFileSync(join(cwd, path), content);
    git(cwd, 'add', '--', path);
    git(cwd, 'commit', '-m', `Update ${path}`);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  const leaderHasFile = (path: string): boolean => (
    spawnSync('git', ['cat-file', '-e', `refs/heads/${config.leaderBranch}:${path}`], { cwd: config.repoRoot }).status === 0
  );

  async function start(): Promise<OrchestratorHandle> {
    active = await startMergeOrchestrator(config);
    return active;
  }

  /** The worker has its merged work, a later leader commit and new work; the leader then drops the first two. */
  async function dropBoth(): Promise<{ handle: OrchestratorHandle; merged: string; dropped: string; base: string }> {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const merged = commit(worker.worktreePath, 'worker.txt', 'worker work\n');
    await handle.pollOnce();
    expect(leaderHasFile('worker.txt')).toBe(true);
    const dropped = commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    await handle.pollOnce();
    commit(worker.worktreePath, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);
    return { handle, merged, dropped, base };
  }

  it.each([[false], [true]])('stays out when the leader restores only the worker commit (restart: %s)', async (restart) => {
    const { handle: first, merged, base } = await dropBoth();
    let handle = first;
    if (restart) {
      await handle.drainAndStop();
      handle = await start();
      await handle.registerWorker(fixture.workers[0].name, base);
      await handle.pollOnce();
    }
    git(config.repoRoot, 'cherry-pick', merged);
    await handle.pollOnce();
    await handle.pollOnce();

    expect(leaderHasFile('leader-own.txt')).toBe(false);
    expect(leaderHasFile('newer.txt')).toBe(false);
    expect((await handle.drainAndStop()).unmerged).toEqual([{ workerName: fixture.workers[0].name, reason: 'worker-base-unknown' }]);
  });

  it('does not hold the worker when the leader restores both commits', async () => {
    const { handle, merged, dropped } = await dropBoth();
    git(config.repoRoot, 'cherry-pick', merged, dropped);
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });

  it.each(['copied', 'original'] as const)('stays out when the restored commit (%s) was still waiting for another worker', async (restored) => {
    const [worker, receiver] = fixture.workers;
    commit(config.repoRoot, 'worker.txt', 'start\n');
    const base = git(config.repoRoot, 'rev-parse', 'HEAD');
    for (const { worktreePath } of [worker, receiver]) git(worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await handle.registerWorker(receiver.name, base);
    // The other worker cannot take the merge while it has its own unsaved edit of the file.
    writeFileSync(join(receiver.worktreePath, 'worker.txt'), 'unsaved\n');
    const merged = commit(worker.worktreePath, 'worker.txt', 'worker work\n');
    await handle.pollOnce();
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:worker.txt`)).toBe('worker work');
    const landed = git(config.repoRoot, 'rev-parse', 'HEAD');

    commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    commit(worker.worktreePath, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', restored === 'original' ? landed : base);
    if (restored === 'copied') git(config.repoRoot, 'cherry-pick', merged);
    await handle.pollOnce();
    await handle.pollOnce();

    expect(leaderHasFile('leader-own.txt')).toBe(false);
    expect(leaderHasFile('newer.txt')).toBe(false);
    expect((await handle.drainAndStop()).unmerged).toContainEqual({ workerName: worker.name, reason: 'worker-base-unknown' });
  });

  it.each(['worker commit', 'leader commit'])('merges the worker when the leader restores both commits between polls, the %s first', async (first) => {
    const { handle, merged, dropped } = await dropBoth();
    const order = first === 'worker commit' ? [merged, dropped] : [dropped, merged];
    git(config.repoRoot, 'cherry-pick', order[0]);
    await handle.pollOnce();
    await handle.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);
    git(config.repoRoot, 'cherry-pick', order[1]);
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });
});
