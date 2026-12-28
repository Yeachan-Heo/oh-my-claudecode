// Regression tests for the fan-out rebase target recorded before `git rebase <leader>`.
// The saved ontoSha can be stale when the leader moves between the snapshot and Git
// resolving the branch. Recovery must prove the target from the worker's HEAD reflog.
// Uses real git via the ephemeral git fixture.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';

describe('auto-merge rebase target proof', () => {
  let fixture: GitFixture;
  let handles: OrchestratorHandle[] = [];

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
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

  function isAncestorOfLeader(repoRoot: string, leaderBranch: string, sha: string): boolean {
    return isAncestor(repoRoot, sha, `refs/heads/${leaderBranch}`);
  }

  afterEach(async () => {
    for (const handle of handles) {
      try {
        await handle.drainAndStop();
      } catch {
        // The test already stopped the service.
      }
    }
    handles = [];
    vi.unstubAllEnvs();
    await fixture?.cleanup();
  });

  /**
   * Build the persisted state left by an owner that snapshot ontoSha=L1, saw the leader move
   * to L2 before `git rebase leader` resolved it, and exited before saving a replacement base.
   */
  async function setupStaleRebase(teamName: string): Promise<{
    repoRoot: string;
    instanceId: string;
    config: OrchestratorConfig;
    leaderL1: string;
    leaderL2: string;
    originalSha: string;
    rebasedSha: string;
  }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader-l1.txt'), 'leader L1\n');
    git(repoRoot, 'add', 'leader-l1.txt');
    git(repoRoot, 'commit', '-qm', 'leader L1');
    const leaderL1 = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0];
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');

    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: originalSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: {
            baseSha: base,
            originalSha,
            ontoSha: leaderL1,
            kind: 'rebase',
          },
        },
      },
    }));

    writeFileSync(join(repoRoot, 'leader-l2.txt'), 'leader L2\n');
    git(repoRoot, 'add', 'leader-l2.txt');
    git(repoRoot, 'commit', '-qm', 'leader L2');
    const leaderL2 = git(repoRoot, 'rev-parse', 'HEAD');

    // Git resolves the leader branch target here, after the saved L1 snapshot.
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);
    const rebasedSha = git(worker.worktreePath, 'rev-parse', 'HEAD');
    expect(rebasedSha).not.toBe(originalSha);
    expect(isAncestor(repoRoot, leaderL2, rebasedSha)).toBe(true);

    const config: OrchestratorConfig = {
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 1_000,
    };
    return { repoRoot, instanceId, config, leaderL1, leaderL2, originalSha, rebasedSha };
  }

  it('does not merge leader L2 back after the stale rebase when the leader is reset to L1', async () => {
    const teamName = `rebase-stale-reset-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, leaderL1, leaderL2, rebasedSha } = await setupStaleRebase(teamName);
    git(repoRoot, 'reset', '--hard', leaderL1);

    const successor = await startMergeOrchestrator(config);
    handles.push(successor);
    await successor.registerWorker('worker-1');
    const drained = await successor.drainAndStop();
    handles = handles.filter((handle) => handle !== successor);

    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leaderL1);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, leaderL2)).toBe(false);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedSha)).toBe(false);
    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'),
      'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
    expect(persisted.verified?.bases?.['worker-1']).toBeUndefined();
    expect(persisted.verified?.retiredBases?.['worker-1']).toEqual(expect.objectContaining({ ontoSha: leaderL1 }));
  }, 30_000);

  it('merges the rebased worker when the leader stays at L2', async () => {
    const teamName = `rebase-stale-forward-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, leaderL2, rebasedSha } = await setupStaleRebase(teamName);

    const successor = await startMergeOrchestrator(config);
    handles.push(successor);
    await successor.registerWorker('worker-1');
    const drained = await successor.drainAndStop();
    handles = handles.filter((handle) => handle !== successor);

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, leaderL2)).toBe(true);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedSha)).toBe(true);
  }, 30_000);
});
