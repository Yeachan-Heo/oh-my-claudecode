import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('worktree creation base after a restart', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;
  let teamName: string;
  let instanceId: string;
  let base: string;

  beforeEach(async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    teamName = `restart-base-${randomUUID().slice(0, 12)}`;
    instanceId = randomUUID();
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    appendFileSync(join(fixture.repoRoot, git('rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    base = fixture.getBranchSha(fixture.leaderBranch);
  });

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: fixture.repoRoot, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function onLeader(sha: string): boolean {
    return git('rev-list', `refs/heads/${fixture.leaderBranch}`).split('\n').includes(sha);
  }

  async function start(): Promise<OrchestratorHandle> {
    active = await startMergeOrchestrator({
      teamName, instanceId, repoRoot: fixture.repoRoot, leaderBranch: fixture.leaderBranch, cwd: fixture.repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    });
    return active;
  }

  async function stop(): Promise<Array<{ workerName: string; reason: string }>> {
    const handle = active!;
    active = undefined;
    return (await handle.drainAndStop()).unmerged;
  }

  it('does not merge removed work again when restarts supply the creation base', async () => {
    const first = await start();
    await first.registerWorker('worker-1', base);
    await first.registerWorker('worker-2', base);
    const published = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    await first.pollOnce();
    expect(onLeader(published)).toBe(true);
    expect(await stop()).toEqual([]);

    git('reset', '--hard', base);
    const removed = [{ workerName: 'worker-1', reason: 'worker-base-unknown' }];
    // The first restart drops the saved base because the leader no longer has it; later ones must still remember the worker.
    const second = await start();
    await second.registerWorker('worker-1', base);
    await second.pollOnce();
    expect(await stop()).toEqual(removed);
    // This owner stops after registering only the other worker.
    const third = await start();
    await third.registerWorker('worker-2', base);
    await stop();
    const fourth = await start();
    await fourth.registerWorker('worker-1', base);
    await fourth.pollOnce();
    expect(await stop()).toEqual(removed);
    expect(onLeader(published)).toBe(false);
  }, 60_000);

  it('merges new work after a restart that supplies the creation base', async () => {
    const first = await start();
    await first.registerWorker('worker-1', base);
    await first.registerWorker('worker-2', base);
    const published = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    await first.pollOnce();
    expect(await stop()).toEqual([]);

    const later = await fixture.commitFile('worker-1', 'later.txt', 'later\n');
    const second = await start();
    await second.registerWorker('worker-1', base);
    await second.pollOnce();
    expect(onLeader(published)).toBe(true);
    expect(onLeader(later)).toBe(true);
  }, 60_000);

  it('uses the creation base again for a worker that was removed and added back', async () => {
    const first = await start();
    await first.registerWorker('worker-1', base);
    const work = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    await first.unregisterWorker('worker-1');
    expect(await stop()).toEqual([]);

    const second = await start();
    await second.registerWorker('worker-1', base);
    await second.pollOnce();
    expect(onLeader(work)).toBe(true);
  }, 60_000);

  it('does not restore a fenced base after an integrated worker tip and a leader rewind', async () => {
    const first = await start();
    await first.registerWorker('worker-1', base);
    expect(await stop()).toEqual([]);

    const published = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    git('reset', '--hard', published);
    expect(git('rev-parse', `refs/heads/${fixture.leaderBranch}`)).toBe(published);

    const second = await start();
    await second.registerWorker('worker-1', base);
    git('reset', '--hard', base);
    await second.pollOnce();
    expect(await stop()).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(onLeader(published)).toBe(false);
  }, 60_000);
});
