// Regression: an owner saved an unmerged worker tip, then the worker amended it while no owner ran.
// The saved base is restored only for a contiguous commit/amend-only reflog from the saved tip and
// only while that original work was not published and then removed from the leader.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';

describe('pending registration bases after worker amendments', () => {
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

  function isAncestorOfLeader(ancestor: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', ancestor, `refs/heads/${fixture.leaderBranch}`], {
        cwd: fixture.repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  async function setup(teamName: string) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const config: OrchestratorConfig = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    return { repoRoot, base, worker, config };
  }

  /** Save an unmerged worker tip: register the owner with a zero drain budget so it neither merges nor inspects. */
  async function saveUnmergedTip(
    config: OrchestratorConfig,
    workerName: string,
    base: string,
  ): Promise<string> {
    const tip = fixture.getBranchSha(fixture.workers[0]!.branch);
    const first = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    active = first;
    await first.registerWorker(workerName, base);
    await first.drainAndStop();
    active = undefined;
    return tip;
  }

  function amendsWorkerTip(worker: GitFixture['workers'][number], message: string): string {
    writeFileSync(join(worker.worktreePath, 'worker.txt'), `${message}\n`);
    git(worker.worktreePath, 'add', 'worker.txt');
    git(worker.worktreePath, 'commit', '--amend', '-qm', message);
    return fixture.getBranchSha(worker.branch);
  }

  function headReflogPath(cwd: string): string {
    const reported = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
    return isAbsolute(reported) ? reported : join(cwd, reported);
  }

  function pendingBases(repoRoot: string, teamName: string): Record<string, { baseSha: string }> {
    const path = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');
    const state = JSON.parse(readFileSync(path, 'utf-8')) as {
      verified?: { pendingBases?: Record<string, { baseSha: string }> };
    };
    return state.verified?.pendingBases ?? {};
  }

  it('merges an amended saved tip when the leader did not change', async () => {
    const teamName = `pending-amend-merge-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const original = await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    const amended = amendsWorkerTip(worker, 'amended result');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(original)).toBe(false);
    expect(isAncestorOfLeader(amended)).toBe(true);
    expect(readFileSync(join(repoRoot, 'worker.txt'), 'utf-8')).toBe('amended result\n');
  }, 30_000);

  it.each([
    ['amended the saved tip and reverted it', true],
    ['only reverted the saved tip', false],
  ])('merges new work of a worker that %s between owners', async (_name, amends) => {
    const teamName = `pending-amend-revert-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    if (amends) amendsWorkerTip(worker, 'amended result');
    git(worker.worktreePath, 'revert', '--no-edit', 'HEAD');
    const replaced = await fixture.commitFile(worker.name, 'replacement.txt', 'replacement\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(replaced)).toBe(true);
    expect(existsSync(join(repoRoot, 'worker.txt'))).toBe(false);
    expect(readFileSync(join(repoRoot, 'replacement.txt'), 'utf-8')).toBe('replacement\n');
  }, 30_000);

  it.each([false, true])('holds an amended saved tip that was published and undone between owners, with the leader reflog expired: %s', async (expired) => {
    const teamName = `pending-amend-undone-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'publish worker', worker.branch);
    amendsWorkerTip(worker, 'amended result');
    git(repoRoot, 'reset', '-q', '--hard', base);
    if (expired) git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
  }, 30_000);

  it('merges an amended saved tip after an aborted rebase between owners', async () => {
    const teamName = `pending-amend-aborted-rebase-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const original = await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    git(repoRoot, 'checkout', '-q', '-b', 'foreign', base);
    writeFileSync(join(repoRoot, 'worker.txt'), 'foreign\n');
    git(repoRoot, 'add', 'worker.txt');
    git(repoRoot, 'commit', '-qm', 'foreign work');
    git(repoRoot, 'checkout', '-q', fixture.leaderBranch);
    expect(() => git(worker.worktreePath, 'rebase', '-q', 'foreign')).toThrow();
    git(worker.worktreePath, 'rebase', '--abort');
    const amended = amendsWorkerTip(worker, 'amended after aborted rebase');
    expect(amended).not.toBe(original);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(amended)).toBe(true);
    expect(isAncestorOfLeader(original)).toBe(false);
    expect(drained.unmerged).toEqual([]);
    expect(readFileSync(join(repoRoot, 'worker.txt'), 'utf-8')).toBe('amended after aborted rebase\n');
  }, 30_000);

  it('keeps an amended saved tip held when the saved leader evidence is missing', async () => {
    const teamName = `pending-amend-no-leader-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    const statePath = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf-8')) as { verified: { leaderShas?: unknown } };
    delete state.verified.leaderShas;
    writeFileSync(statePath, JSON.stringify(state));
    const amended = amendsWorkerTip(worker, 'amended without leader evidence');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 2; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestorOfLeader(amended)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);
  }, 30_000);

  it.each([
    ['merges saved work that the worker rebased onto its own earlier commit', false, false],
    ['merges saved work that the worker rebased onto its own earlier commit and amended', true, false],
    ['holds saved work rebased onto its own earlier commit after it took a removed leader commit', false, true],
  ])('%s', async (_name, amend, takesRemoved) => {
    const teamName = `pending-own-rebase-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    const replaced = await fixture.commitFile(worker.name, 'worker.txt', 'second\n');
    await saveUnmergedTip(config, worker.name, base);
    if (takesRemoved) {
      writeFileSync(join(repoRoot, 'removed.txt'), 'removed\n');
      git(repoRoot, 'add', 'removed.txt');
      git(repoRoot, 'commit', '-qm', 'leader work removed later');
      git(worker.worktreePath, 'cherry-pick', fixture.getBranchSha(fixture.leaderBranch));
      git(repoRoot, 'reset', '-q', '--hard', base);
    }
    git(worker.worktreePath, '-c', 'user.name=Rebased', 'rebase', '-q', '--force-rebase', first);
    const tip = amend ? amendsWorkerTip(worker, 'amended result') : fixture.getBranchSha(worker.branch);
    expect(tip).not.toBe(replaced);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(tip)).toBe(!takesRemoved);
    expect(drained.unmerged).toEqual(takesRemoved ? [{ workerName: worker.name, reason: 'worker-base-unknown' }] : []);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
  }, 30_000);

  it('merges saved merge work that the worker rebased with --rebase-merges onto its own earlier commit', async () => {
    const teamName = `pending-own-rebase-merges-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    git(worker.worktreePath, 'checkout', '-qb', 'worker-side');
    await fixture.commitFile(worker.name, 'side.txt', 'side\n');
    git(worker.worktreePath, 'checkout', '-q', worker.branch);
    await fixture.commitFile(worker.name, 'second.txt', 'second\n');
    git(worker.worktreePath, 'merge', '-q', '--no-ff', '-m', 'worker merge', 'worker-side');
    await saveUnmergedTip(config, worker.name, base);
    git(worker.worktreePath, '-c', 'user.name=Rebased', 'rebase', '-q', '--force-rebase', '--rebase-merges', first);
    expect(readFileSync(headReflogPath(worker.worktreePath), 'utf-8')).toMatch(/\(reset\): /);
    const tip = fixture.getBranchSha(worker.branch);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
    expect(pendingBases(repoRoot, teamName)[worker.name]).toBeUndefined();
  }, 30_000);

  it('merges saved work that the worker force-rebased onto a newer worker commit', async () => {
    const teamName = `pending-own-newer-rebase-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await fixture.commitFile(worker.name, 'worker.txt', 'saved\n');
    await saveUnmergedTip(config, worker.name, base);
    const earlier = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    await fixture.commitFile(worker.name, 'second.txt', 'second\n');
    git(worker.worktreePath, 'rebase', '-q', '--force-rebase', earlier);
    const tip = fixture.getBranchSha(worker.branch);
    expect(tip).not.toBe(earlier);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
    expect(pendingBases(repoRoot, teamName)[worker.name]).toBeUndefined();
  }, 30_000);

  it('merges an amended saved tip after the worker rebased onto the leader', async () => {
    const teamName = `pending-amend-rebase-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const original = await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const leader = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);
    const amended = amendsWorkerTip(worker, 'amended after rebase');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(leader)).toBe(true);
    expect(isAncestorOfLeader(original)).toBe(false);
    expect(isAncestorOfLeader(amended)).toBe(true);
    expect(readFileSync(join(repoRoot, 'worker.txt'), 'utf-8')).toBe('amended after rebase\n');
  }, 30_000);

  it('keeps an amended saved tip held when the original was merged and then removed from the leader', async () => {
    const teamName = `pending-amend-removed-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const original = await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    git(repoRoot, 'merge', '--no-ff', '-qm', 'publish original worker tip', worker.branch);
    git(repoRoot, 'reset', '--hard', base);
    const amended = amendsWorkerTip(worker, 'amended after removal');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 2; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestorOfLeader(original)).toBe(false);
    expect(isAncestorOfLeader(amended)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);
  }, 30_000);

  it.each(['reset', 'revert'])('keeps an amended worker held when it reset to a removed leader commit first, recorded as %s', async (action) => {
    const teamName = `pending-amend-reset-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed leader work\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'leader commit later removed');
    const removedLeader = fixture.getBranchSha(fixture.leaderBranch);
    vi.stubEnv('GIT_REFLOG_ACTION', action);
    git(worker.worktreePath, 'reset', '--hard', removedLeader);
    vi.stubEnv('GIT_REFLOG_ACTION', undefined);
    writeFileSync(join(worker.worktreePath, 'removed.txt'), 'amended removed leader work\n');
    git(worker.worktreePath, 'add', 'removed.txt');
    git(worker.worktreePath, 'commit', '--amend', '-qm', 'amended removed leader commit');
    const amended = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'reset', '--hard', base);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 2; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestorOfLeader(amended)).toBe(false);
    expect(isAncestorOfLeader(removedLeader)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);
  }, 30_000);

  it('keeps an amended saved tip held when the reflog no longer reaches it', async () => {
    const teamName = `pending-amend-expired-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const original = await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    const amended = amendsWorkerTip(worker, 'amended after expiry');
    const log = headReflogPath(worker.worktreePath);
    const kept = readFileSync(log, 'utf-8').split('\n').filter((line) => line.trim() && !line.includes(original));
    writeFileSync(log, kept.length > 0 ? `${kept.join('\n')}\n` : '');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 2; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestorOfLeader(amended)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);
  }, 30_000);

  it('keeps a worker held when it amended a merge commit', async () => {
    const teamName = `pending-amend-merge-commit-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    git(repoRoot, 'checkout', '-q', '-b', 'side', base);
    writeFileSync(join(repoRoot, 'side.txt'), 'side\n');
    git(repoRoot, 'add', 'side.txt');
    git(repoRoot, 'commit', '-qm', 'side work');
    git(repoRoot, 'checkout', '-q', fixture.leaderBranch);
    git(worker.worktreePath, 'merge', '--no-ff', '-qm', 'merge side into worker', 'side');
    await saveUnmergedTip(config, worker.name, base);
    const amended = amendsWorkerTip(worker, 'amended merge commit');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 2; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestorOfLeader(amended)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);
  }, 30_000);

  it('keeps an amended saved tip held when the leader dropped a commit the worker had taken in', async () => {
    const teamName = `pending-amend-rewound-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    writeFileSync(join(repoRoot, 'removed.txt'), 'leader work\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'leader commit later removed');
    const removedLeader = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'merge', '-q', '--ff-only', removedLeader);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    const amended = amendsWorkerTip(worker, 'amended on removed leader work');
    git(repoRoot, 'reset', '-q', '--hard', base);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 2; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestorOfLeader(amended)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
  }, 30_000);
});
