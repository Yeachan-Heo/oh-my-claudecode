import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { git, leaderSha } from './helpers/reflog-off-helpers.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('commits after the copies of an adopted rebase without reflogs', () => {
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

  it('does not restore a withdrawn leader commit that follows the leader\'s own copy of the worker commit', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `adopted-suffix-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    const wt = worker.worktreePath;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    for (const [cwd, name] of [[repoRoot, 'HEAD'], [wt, 'HEAD'], [repoRoot, `refs/heads/${leaderBranch}`]] as const) {
      const log = git(cwd, 'rev-parse', '--git-path', `logs/${name}`);
      rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
    }
    const leaderCommit = (path: string): string => {
      writeFileSync(join(repoRoot, path), `${path}\n`);
      git(repoRoot, 'add', path);
      git(repoRoot, 'commit', '-q', '-m', `leader ${path}`);
      return fixture.getBranchSha(leaderBranch);
    };
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name, base);
    const original = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    const target = leaderCommit('target.txt');
    // The owner sees this rebase, which stops after it has copied the worker commit.
    expect(() => git(wt, 'rebase', '--exec', 'false', leaderBranch)).toThrow();
    await owner.pollOnce();
    expect(git(wt, 'status')).toContain('rebase in progress');
    await owner.drainAndStop({ handOff: true });
    active = undefined;

    git(repoRoot, 'cherry-pick', original);
    const withdrawn = leaderCommit('withdrawn.txt');
    git(wt, 'rebase', '--abort');
    git(wt, 'rebase', '-q', leaderBranch);
    expect(fixture.getBranchSha(worker.branch)).toBe(withdrawn);
    expect(git(wt, 'rev-parse', 'ORIG_HEAD')).toBe(original);
    git(repoRoot, 'reset', '-q', '--hard', target);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;
    expect(leaderSha(repoRoot, leaderBranch)).toBe(target);
    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);
});
