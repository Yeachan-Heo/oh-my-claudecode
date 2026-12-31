// `git checkout -B` moves a worker branch without writing ORIG_HEAD, so without reflogs nothing shows the move.

import { appendFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { commitWithFile, git, isAncestor, leaderSha } from './helpers/reflog-off-helpers.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('auto-merge of a worker moved with git checkout -B without reflogs', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  it('holds an integrated worker that took an amended leader commit which was undone', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-amended-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    const leaderRef = `refs/heads/${fixture.leaderBranch}`;
    for (const [cwd, path] of [[repoRoot, 'logs/HEAD'], [worker.worktreePath, 'logs/HEAD'], [repoRoot, `logs/${leaderRef}`],
      [repoRoot, `logs/refs/heads/${worker.branch}`]] as const) {
      const log = git(cwd, 'rev-parse', '--git-path', path);
      rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
    }
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };

    // The leader took the worker's commit and added its own.
    const original = await fixture.commitFile(worker.name, 'work.txt', 'work\n');
    const kept = commitWithFile(repoRoot, original, [original], { path: 'leader.txt', content: 'kept\n' }, 'leader change');
    git(repoRoot, 'update-ref', leaderRef, kept);
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker(worker.name, base);
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;

    // Between owners the leader amended its commit, the worker moved onto it, and the leader went back.
    const amended = commitWithFile(repoRoot, original, [original], { path: 'dropped.txt', content: 'dropped\n' }, 'leader change, amended');
    git(repoRoot, 'update-ref', leaderRef, amended);
    git(worker.worktreePath, 'checkout', '-q', '-B', worker.branch, amended);
    expect(() => git(worker.worktreePath, 'rev-parse', '--verify', '--quiet', 'ORIG_HEAD')).toThrow();
    git(repoRoot, 'update-ref', leaderRef, kept);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestor(repoRoot, amended, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(existsSync(join(repoRoot, 'dropped.txt'))).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);
});
