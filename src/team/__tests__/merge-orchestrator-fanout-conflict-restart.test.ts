// Regression: a fan-out rebase conflict paused while its owner exits must not publish its old base.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a fan-out rebase conflict whose owner exited without reflogs', () => {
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
    return execFileSync('git', args, {
      cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
    }).trim();
  }

  /**
   * An owner merges one worker and its fan-out rebase of the other stops on a conflict,
   * then stops while that rebase is paused. Reflogs are off throughout.
   */
  async function stopOwnerDuringFanOutConflict() {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `fanout-conflict-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const trigger = fixture.workers[0]!;
    const other = fixture.workers[1]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    for (const cwd of [repoRoot, trigger.worktreePath, other.worktreePath]) {
      const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
    }
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(trigger.name, base);
    await owner.registerWorker(other.name, base);
    writeFileSync(join(trigger.worktreePath, 'shared.txt'), 'trigger\n');
    writeFileSync(join(trigger.worktreePath, 'other.txt'), 'other\n');
    git(trigger.worktreePath, 'add', 'shared.txt', 'other.txt');
    git(trigger.worktreePath, 'commit', '-q', '-m', 'trigger work');
    await fixture.commitFile(other.name, 'shared.txt', 'other worker\n');
    await owner.pollOnce();
    expect(git(other.worktreePath, 'status')).toContain('rebase in progress');
    const target = fixture.getBranchSha(leaderBranch);
    await owner.drainAndStop({ handOff: true });
    active = undefined;
    const finish = (): string => {
      writeFileSync(join(other.worktreePath, 'shared.txt'), 'resolved\n');
      git(other.worktreePath, 'add', 'shared.txt');
      git(other.worktreePath, 'rebase', '--continue');
      return fixture.getBranchSha(other.branch);
    };
    const startSuccessor = async (): Promise<OrchestratorHandle> => {
      const successor = await startMergeOrchestrator(config);
      active = successor;
      await successor.registerWorker(other.name);
      await successor.registerWorker(trigger.name);
      for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
      return successor;
    };
    const inLeader = (sha: string): boolean => git(repoRoot, 'branch', '--contains', sha, '--format=%(refname:short)')
      .split('\n').includes(leaderBranch);
    return { repoRoot, other, base, target, finish, startSuccessor, inLeader };
  }

  it('holds a fan-out rebase conflict whose resolution changed the commit after its owner exited without reflogs', async () => {
    const { target, finish, startSuccessor, inLeader } = await stopOwnerDuringFanOutConflict();
    const resolved = finish();

    await startSuccessor();
    expect(inLeader(resolved)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(target);
  }, 30_000);

  it('merges nothing after a fan-out conflict is aborted without reflogs', async () => {
    const { repoRoot, other, target, startSuccessor, inLeader } = await stopOwnerDuringFanOutConflict();
    const original = fixture.getBranchSha(other.branch);
    git(other.worktreePath, 'rebase', '--abort');

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(target);
    expect(inLeader(original)).toBe(false);
    expect(existsSync(join(repoRoot, 'shared.txt'))).toBe(true);
  }, 30_000);

  it('does not bring back removed leader commits when a fan-out conflict is finished after a leader rewind without reflogs', async () => {
    const { repoRoot, base, finish, startSuccessor } = await stopOwnerDuringFanOutConflict();
    finish();
    git(repoRoot, 'reset', '-q', '--hard', base);

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'other.txt'))).toBe(false);
  }, 30_000);
});
