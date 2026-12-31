// An owner that died during a merge leaves a retired base. A leader reflog that Git has expired since cannot prove that the
// merge was never published and undone.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';

describe.skipIf(process.platform === 'win32')('a base retired by an owner that died during a merge', () => {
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

  it.each([
    ['holds the worker when its published work was undone and expired from the leader reflog', true],
    ['merges the worker when nothing was published', false],
  ])('%s', async (_name, published) => {
    const teamName = `retired-expired-${randomUUID().slice(0, 12)}`;
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe' }).trim();
    const gitPath = (path: string): string => resolve(repoRoot, git('rev-parse', '--git-path', path));
    appendFileSync(gitPath('info/exclude'), '.omc/\n');
    const worker = fixture.workers[0]!;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git('add', 'leader.txt');
    git('commit', '-qm', 'leader work');
    const onto = fixture.getBranchSha(fixture.leaderBranch);
    const config: OrchestratorConfig = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };

    // Keep the state that an owner leaves when it dies while the merge hook runs.
    const state = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');
    const crashed = join(repoRoot, '.omc', 'crashed-state.json');
    const hook = join(gitPath('hooks'), 'pre-merge-commit');
    mkdirSync(gitPath('hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\ncp '${state}' '${crashed}'\nexit 1\n`, { mode: 0o755 });
    active = await startMergeOrchestrator(config);
    await active.registerWorker(worker.name, base);
    await active.pollOnce();
    await active.drainAndStop();
    active = undefined;
    rmSync(hook);
    copyFileSync(crashed, state);
    if (published) {
      git('merge', '-q', '--no-ff', '-m', 'publish worker', worker.branch);
      git('reset', '-q', '--hard', onto);
      git('reflog', 'expire', '--expire-unreachable=now', '--all');
    }

    active = await startMergeOrchestrator(config);
    await active.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await active.pollOnce();
    const drained = await active.drainAndStop();
    active = undefined;

    expect(existsSync(join(repoRoot, 'worker.txt'))).toBe(!published);
    expect(drained.unmerged).toEqual(published ? [{ workerName: worker.name, reason: 'worker-base-unknown' }] : []);
  }, 30_000);
});
