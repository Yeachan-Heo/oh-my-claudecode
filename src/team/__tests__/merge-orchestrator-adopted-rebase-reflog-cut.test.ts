// Regression: an adopted rebase whose surviving HEAD reflog no longer reaches the original tip must
// keep the worker held and its evidence retained until the reflog proves the outcome.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('an adopted rebase with a truncated HEAD reflog', () => {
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

  it.each(['same owner', 'owner restart'] as const)(
    'merges after the full reflog returns while holding the worker while it is cut (%s)',
    async (next) => {
      vi.stubEnv('OMC_RUNTIME_V2', '1');
      vi.stubEnv('OMC_STATE_DIR', undefined);
      vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
      vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
      const teamName = `adopted-reflog-cut-${randomUUID().slice(0, 12)}`;
      fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
      const repoRoot = realpathSync(fixture.repoRoot);
      const { leaderBranch } = fixture;
      const worker = fixture.workers[0]!;
      appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
      const base = fixture.getBranchSha(leaderBranch);
      const config = {
        teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
        pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
      };
      let owner = await startMergeOrchestrator(config);
      active = owner;
      await owner.registerWorker(worker.name, base);
      await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
      writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
      writeFileSync(join(repoRoot, 'other.txt'), 'other\n');
      git(repoRoot, 'add', 'shared.txt', 'other.txt');
      git(repoRoot, 'commit', '-q', '-m', 'other work');
      const leaderTarget = fixture.getBranchSha(leaderBranch);
      expect(() => git(worker.worktreePath, 'rebase', leaderBranch)).toThrow();
      await owner.pollOnce();
      expect(git(worker.worktreePath, 'status')).toContain('rebase in progress');
      writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
      git(worker.worktreePath, 'add', 'shared.txt');
      git(worker.worktreePath, 'rebase', '--continue');
      const resolved = fixture.getBranchSha(worker.branch);

      const reported = git(worker.worktreePath, 'rev-parse', '--git-path', 'logs/HEAD');
      const reflogPath = isAbsolute(reported) ? reported : join(worker.worktreePath, reported);
      const fullReflog = readFileSync(reflogPath, 'utf-8');
      const cutReflog = `${fullReflog.split('\n')
        .filter((line) => /rebase \((?:continue|finish)\)/.test(line)).join('\n')}\n`;
      expect(cutReflog).toContain('rebase (continue)');
      expect(cutReflog).toContain('rebase (finish)');
      const inLeader = (sha: string): boolean => git(repoRoot, 'branch', '--contains', sha, '--format=%(refname:short)')
        .split('\n').includes(leaderBranch);

      writeFileSync(reflogPath, cutReflog);
      await owner.pollOnce();
      expect(fixture.getBranchSha(leaderBranch)).toBe(leaderTarget);
      expect(inLeader(resolved)).toBe(false);
      await owner.pollOnce();
      expect(fixture.getBranchSha(leaderBranch)).toBe(leaderTarget);
      expect(inLeader(resolved)).toBe(false);

      if (next === 'owner restart') {
        await owner.drainAndStop({ handOff: true });
        active = undefined;
        owner = await startMergeOrchestrator(config);
        active = owner;
        await owner.registerWorker(worker.name);
        await owner.pollOnce();
        expect(fixture.getBranchSha(leaderBranch)).toBe(leaderTarget);
        expect(inLeader(resolved)).toBe(false);
      }

      writeFileSync(reflogPath, fullReflog);
      for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();
      expect(inLeader(resolved)).toBe(true);
    },
    30_000,
  );
});
