// Regression: with core.logAllRefUpdates=false a synchronous rebase in fanOutRebase
// has no HEAD reflog. Within this process the unchanged leader tip is still proof.

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('auto-merge fan-out rebase without reflogs', () => {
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

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function leaderSha(repoRoot: string, branch: string): string {
    return git(repoRoot, 'rev-parse', `refs/heads/${branch}`);
  }

  function isAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
        cwd: repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  it('keeps a rebased peer mergeable when HEAD reflogs are disabled', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    await handle.registerWorker('worker-1', base);
    await handle.registerWorker('worker-2', base);
    const worker1Sha = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'w2.txt', 'two\n');
    const worker1Branch = fixture.workers[0]!.branch;
    const worker2Branch = fixture.workers[1]!.branch;

    await handle.pollOnce();
    expect(isAncestor(repoRoot, worker1Sha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    // The fan-out rebase rewrites worker-2, and the next poll must still see it as mergeable.
    for (let attempt = 0; attempt < 4 && !isAncestor(repoRoot, fixture.getBranchSha(worker2Branch), leaderSha(repoRoot, fixture.leaderBranch)); attempt += 1) {
      await handle.pollOnce();
    }
    expect(worker2Sha).not.toBe(fixture.getBranchSha(worker2Branch));
    expect(isAncestor(repoRoot, fixture.getBranchSha(worker2Branch), leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
    expect(persisted.verified?.bases?.['worker-2']).toBe(fixture.getBranchSha(worker2Branch));
    expect(persisted.verified?.retiredBases?.['worker-2']).toBeUndefined();
    expect(isAncestor(repoRoot, fixture.getBranchSha(worker1Branch), leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
  }, 30_000);
});
