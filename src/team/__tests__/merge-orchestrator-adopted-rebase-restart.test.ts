// Regression: a rebase the worker started itself must not leave its old base for the next owner to trust.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a worker-started rebase that finishes between two owners', () => {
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

  /** An owner sees the worker's paused rebase onto `target` and stops, unless it is kept. */
  async function stopOwnerDuringRebase(reflogs: 'on' | 'off', target: 'leader' | 'foreign', keepOwner = false) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `adopted-rebase-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    if (reflogs === 'off') {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      for (const cwd of [repoRoot, worker.worktreePath]) {
        const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
        rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
      }
    }
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    if (target === 'foreign') git(repoRoot, 'checkout', '-q', '-b', 'foreign');
    writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
    writeFileSync(join(repoRoot, 'other.txt'), 'other\n');
    git(repoRoot, 'add', 'shared.txt', 'other.txt');
    git(repoRoot, 'commit', '-q', '-m', 'other work');
    if (target === 'foreign') git(repoRoot, 'checkout', '-q', leaderBranch);
    expect(() => git(worker.worktreePath, 'rebase', target === 'foreign' ? 'foreign' : leaderBranch)).toThrow();
    await owner.pollOnce();
    expect(git(worker.worktreePath, 'status')).toContain('rebase in progress');
    if (!keepOwner) {
      await owner.drainAndStop({ handOff: true });
      active = undefined;
    }

    const finish = (): string => {
      writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
      git(worker.worktreePath, 'add', 'shared.txt');
      git(worker.worktreePath, 'rebase', '--continue');
      return fixture.getBranchSha(worker.branch);
    };
    const startSuccessor = async (): Promise<OrchestratorHandle> => {
      const successor = await startMergeOrchestrator(config);
      active = successor;
      await successor.registerWorker(worker.name);
      for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
      return successor;
    };
    const inLeader = (sha: string): boolean => git(repoRoot, 'branch', '--contains', sha, '--format=%(refname:short)')
      .split('\n').includes(leaderBranch);
    return { repoRoot, worker, base, owner, finish, startSuccessor, inLeader };
  }

  it.each(['on', 'off'] as const)('does not bring back removed leader commits with reflogs %s', async (reflogs) => {
    const { repoRoot, base, finish, startSuccessor } = await stopOwnerDuringRebase(reflogs, 'leader');
    finish();
    git(repoRoot, 'reset', '-q', '--hard', base);

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'other.txt'))).toBe(false);
  }, 30_000);

  it.each(['on', 'off'] as const)('does not publish commits that never were in the leader with reflogs %s', async (reflogs) => {
    const { base, finish, startSuccessor } = await stopOwnerDuringRebase(reflogs, 'foreign');
    finish();

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
  }, 30_000);

  it.each(['on', 'off'] as const)('merges the result while the leader keeps its commits with reflogs %s', async (reflogs) => {
    const { finish, startSuccessor, inLeader } = await stopOwnerDuringRebase(reflogs, 'leader');
    const resolved = finish();

    await startSuccessor();
    expect(inLeader(resolved)).toBe(true);
  }, 30_000);

  it.each(['leader', 'foreign'] as const)('merges later work after a rebase onto the %s was aborted', async (target) => {
    const { repoRoot, worker, startSuccessor, inLeader } = await stopOwnerDuringRebase('on', target);
    git(worker.worktreePath, 'rebase', '--abort');
    // The leader drops its conflicting change, so only the base decides.
    if (target === 'leader') {
      git(repoRoot, 'rm', '-q', 'shared.txt');
      git(repoRoot, 'commit', '-q', '-m', 'drop shared');
    }
    const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');

    await startSuccessor();
    expect(inLeader(later)).toBe(true);
  }, 30_000);

  it.each(['abort', 'quit'].flatMap(end => (['leader', 'foreign'] as const).map(target => [end, target] as const)))(
    'merges the unchanged tip and later work after --%s of a rebase onto the %s without reflogs',
    async (end, target) => {
      const { repoRoot, worker, startSuccessor, inLeader } = await stopOwnerDuringRebase('off', target);
      const original = fixture.getBranchSha(worker.branch);
      git(worker.worktreePath, 'rebase', `--${end}`);
      if (end === 'quit') git(worker.worktreePath, 'checkout', '-q', '--force', worker.branch);
      expect(fixture.getBranchSha(worker.branch)).toBe(original);
      if (target === 'leader') {
        git(repoRoot, 'rm', '-q', 'shared.txt');
        git(repoRoot, 'commit', '-q', '-m', 'drop shared');
      }

      const successor = await startSuccessor();
      expect(inLeader(original)).toBe(true);
      const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
      await successor.pollOnce();
      expect(inLeader(later)).toBe(true);
    },
    30_000,
  );

  it.each([
    ['leader', 'the next owner'], ['foreign', 'the next owner'], ['pruned', 'the next owner'],
    ['leader', 'the same owner'], ['foreign', 'the same owner'],
  ] as const)('merges work committed after an abort of a rebase onto the %s without reflogs before %s looks', async (target, next) => {
    const same = next === 'the same owner';
    const { repoRoot, worker, owner, startSuccessor, inLeader } =
      await stopOwnerDuringRebase('off', target === 'leader' ? 'leader' : 'foreign', same);
    git(worker.worktreePath, 'rebase', '--abort');
    if (target === 'leader') {
      git(repoRoot, 'rm', '-q', 'shared.txt');
      git(repoRoot, 'commit', '-q', '-m', 'drop shared');
    }
    if (target === 'pruned') {
      const foreign = git(repoRoot, 'rev-parse', 'foreign');
      git(repoRoot, 'branch', '-q', '-D', 'foreign');
      git(repoRoot, 'prune', '--expire=now');
      expect(() => git(repoRoot, 'cat-file', '-e', foreign)).toThrow();
    }
    const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');

    if (same) await owner.pollOnce();
    else await startSuccessor();
    expect(inLeader(later)).toBe(true);
  }, 30_000);

  it.each(['leader', 'foreign'] as const)(
    'does not publish the %s target after the worker merged its old tip into the rebased branch without reflogs',
    async (target) => {
      const { repoRoot, worker, base, finish, startSuccessor } = await stopOwnerDuringRebase('off', target);
      const original = fixture.getBranchSha(worker.branch);
      finish();
      git(worker.worktreePath, 'merge', '-q', '-s', 'ours', '-m', 'keep the old tip', original);
      if (target === 'leader') git(repoRoot, 'reset', '-q', '--hard', base);

      await startSuccessor();
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    },
    30_000,
  );

  it.each([false, true])(
    'does not restore the base of an aborted rebase without reflogs after the leader dropped the target (later commit: %s)',
    async (commits) => {
      const { repoRoot, worker, base, startSuccessor } = await stopOwnerDuringRebase('off', 'leader');
      git(worker.worktreePath, 'rebase', '--abort');
      git(repoRoot, 'reset', '-q', '--hard', base);
      if (commits) await fixture.commitFile(worker.name, 'later.txt', 'later\n');

      await startSuccessor();
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    },
    30_000,
  );
});
