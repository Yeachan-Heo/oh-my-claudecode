// Regression: registration fences a base when the worker branch moved while no owner watched.
// A partially expired HEAD reflog or a rebase paused during successor registration must not lose
// that pending evidence before its outcome is proven.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';

describe('pending registration bases across reflog expiry and active rebases', () => {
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
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    return { repoRoot, base, worker, config };
  }

  async function registerAndStop(
    config: OrchestratorConfig,
    workerName: string,
    base: string,
  ): Promise<void> {
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker(workerName, base);
    await first.drainAndStop();
    active = undefined;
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

  function createConflictingForeignBranch(repoRoot: string, base: string): void {
    git(repoRoot, 'checkout', '-q', '-b', 'foreign', base);
    writeFileSync(join(repoRoot, 'shared.txt'), 'foreign\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-qm', 'foreign work');
    git(repoRoot, 'checkout', '-q', fixture.leaderBranch);
  }

  it.each([
    ['applies a patch with git am', 'am', true],
    ['applies a patch with git am --3way', 'am --3way', true],
    ['fast-forwards to its own side branch', 'merge --ff-only', true],
    ['merges its own side branch', 'merge --no-ff --no-edit', true],
    ['pulls its own side branch', 'pull --ff-only .', true],
    ['fast-forwards to a side branch that merged another one', 'nested', true],
    ['fast-forwards to a side branch on a dropped leader commit', 'dropped', false],
    ['merges a side branch on a dropped leader commit', 'dropped --no-ff', false],
  ])('registers a worker that %s', async (_name, step, expected) => {
    const teamName = `side-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker, config } = await setup(teamName);
    const wt = worker.worktreePath;
    const integrated = await fixture.commitFile(worker.name, 'worker.txt', 'integrated\n');
    git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'merge integrated worker', worker.branch);
    const merged = fixture.getBranchSha(fixture.leaderBranch);
    const save = (cwd: string, file: string): void => {
      writeFileSync(join(cwd, file), `${file}\n`);
      git(cwd, 'add', file);
      git(cwd, 'commit', '-qm', `Add ${file}`);
    };
    git(wt, 'checkout', '-q', '-b', 'worker-side');
    if (!expected) {
      git(wt, 'merge', '-q', '--ff-only', fixture.leaderBranch);
      save(repoRoot, 'dropped.txt');
      git(wt, 'merge', '-q', '--ff-only', fixture.leaderBranch);
      git(repoRoot, 'reset', '-q', '--hard', merged);
    }
    save(wt, 'side.txt');
    const patch = join(repoRoot, '..', `${teamName}.patch`);
    git(wt, 'format-patch', '-q', '-1', '--output', patch);
    if (step === 'nested') {
      git(wt, 'checkout', '-q', '-b', 'worker-nested', integrated);
      save(wt, 'nested.txt');
      git(wt, 'merge', '-q', '--no-edit', 'worker-side');
      git(wt, 'branch', '-f', 'worker-side', 'HEAD');
    }
    git(wt, 'checkout', '-q', worker.branch);
    if (step.startsWith('am')) git(wt, ...step.split(' '), '-q', patch);
    else if (step === 'dropped --no-ff') git(wt, 'merge', '-q', '--no-ff', '--no-edit', 'worker-side');
    else git(wt, ...(step === 'nested' || step === 'dropped' ? ['merge', '--ff-only'] : step.split(' ')), 'worker-side');
    await fixture.commitFile(worker.name, 'last.txt', 'last\n');
    // Without the leader's reflog, only the worker's own can show where a commit came from.
    git(repoRoot, 'reflog', 'expire', '--expire=now', `refs/heads/${fixture.leaderBranch}`);
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: integrated },
      verified: {
        instanceId: config.instanceId, leaderBranch: fixture.leaderBranch,
        bases: { [worker.name]: integrated }, leaderShas: { [worker.name]: merged },
      },
    }));
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const files = git(repoRoot, 'ls-tree', '--name-only', fixture.leaderBranch).split('\n');
    const { unmerged } = await successor.drainAndStop();
    active = undefined;
    expect(files).not.toContain('dropped.txt');
    expect(files.includes('last.txt')).toBe(expected);
    expect(files.includes('side.txt')).toBe(expected);
    expect(unmerged).toEqual(expected ? [] : [{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('holds append-only commits when a partially expired reflog no longer reaches the saved tip', async () => {
    const teamName = `pending-expired-${randomUUID().slice(0, 12)}`;
    const { base, worker, config } = await setup(teamName);
    await registerAndStop(config, worker.name, base);
    await fixture.commitFile(worker.name, 'one.txt', 'one\n');
    const tip = await fixture.commitFile(worker.name, 'two.txt', 'two\n');

    // Expire every reflog entry that names the saved tip but keep the newer commit entries.
    const log = headReflogPath(worker.worktreePath);
    const kept = readFileSync(log, 'utf-8').split('\n').filter((line) => line.trim() && !line.includes(base));
    expect(kept.length).toBeGreaterThan(0);
    writeFileSync(log, `${kept.join('\n')}\n`);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(tip)).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('holds a worker that fast-forwarded to a dropped leader commit when only its later commit is left in the reflog', async () => {
    const teamName = `pending-expired-forward-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await registerAndStop(config, worker.name, base);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    const leaderWork = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'merge', '-q', '--ff-only', fixture.leaderBranch);
    await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    git(repoRoot, 'reset', '--hard', base);
    // The leader's reflog looks complete again, and the worker's has only the ordinary commit.
    git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);
    const log = headReflogPath(worker.worktreePath);
    const kept = readFileSync(log, 'utf-8').split('\n').filter((line) => line.trim() && !line.includes(base));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain('\tcommit: ');
    writeFileSync(log, `${kept.join('\n')}\n`);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(leaderWork)).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('keeps the worker held when the surviving expired reflog shows a rebase after the saved tip', async () => {
    const teamName = `pending-expired-rebase-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await registerAndStop(config, worker.name, base);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    const leaderWork = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);

    const log = headReflogPath(worker.worktreePath);
    const kept = readFileSync(log, 'utf-8').split('\n').filter((line) => line.trim() && !line.includes(base));
    expect(kept.some((line) => line.includes('rebase ('))).toBe(true);
    writeFileSync(log, `${kept.join('\n')}\n`);
    git(repoRoot, 'reset', '--hard', base);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(leaderWork)).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('holds a saved integration base when expiry prunes the rebase start but leaves pick and finish entries', async () => {
    const teamName = `pending-integration-expired-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker, config } = await setup(teamName);
    const integrated = await fixture.commitFile(worker.name, 'worker.txt', 'integrated\n');
    git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'merge integrated worker', worker.branch);
    const merged = fixture.getBranchSha(fixture.leaderBranch);
    // The worker commits more while no owner watches, then rebases onto leader work that is removed again.
    await fixture.commitFile(worker.name, 'more.txt', 'more\n');
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed leader work\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'removed leader work');
    git(worker.worktreePath, 'rebase', '-q', fixture.leaderBranch);
    const rebased = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'reset', '--hard', merged);
    git(worker.worktreePath, 'reflog', 'expire', '--expire-unreachable=now', '--all');

    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: integrated },
      verified: {
        instanceId: config.instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: { [worker.name]: integrated },
        leaderShas: { [worker.name]: merged },
      },
    }));

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(merged);
    expect(isAncestorOfLeader(rebased)).toBe(false);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(integrated);
  }, 30_000);

  it.each([
    ['merges the replacement of a saved tip that the worker discarded for the current leader', false],
    ['holds the replacement of a saved tip that the worker discarded for a dropped leader commit', true],
  ])('%s', async (_name, dropped) => {
    const teamName = `pending-discarded-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const discarded = await fixture.commitFile(worker.name, 'discarded.txt', 'discarded\n');
    await registerAndStop({ ...config, drainTimeoutMs: 0 }, worker.name, base);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    git(worker.worktreePath, 'reset', '-q', '--hard', fixture.leaderBranch);
    if (dropped) git(repoRoot, 'reset', '-q', '--hard', base);
    const leader = fixture.getBranchSha(fixture.leaderBranch);
    const replacement = await fixture.commitFile(worker.name, 'replacement.txt', 'replacement\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(discarded)).toBe(false);
    expect(isAncestorOfLeader(replacement)).toBe(!dropped);
    expect(drained.unmerged).toEqual(dropped ? [{ workerName: worker.name, reason: 'worker-base-unknown' }] : []);
    if (dropped) expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leader);
  }, 30_000);

  it.each([
    ['merges the replacement of a saved tip that the worker reset to its own earlier commit', false],
    ['holds that replacement when the leader had merged the earlier commit and dropped it', true],
  ])('%s', async (_name, dropped) => {
    const teamName = `pending-rewound-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const earlier = await fixture.commitFile(worker.name, 'earlier.txt', 'earlier\n');
    if (dropped) {
      await registerAndStop(config, worker.name, base);
      expect(isAncestorOfLeader(earlier)).toBe(true);
    }
    const discarded = await fixture.commitFile(worker.name, 'discarded.txt', 'discarded\n');
    await registerAndStop({ ...config, drainTimeoutMs: 0 }, worker.name, base);
    expect(isAncestorOfLeader(discarded)).toBe(false);
    if (dropped) git(repoRoot, 'reset', '-q', '--hard', base);
    git(worker.worktreePath, 'reset', '-q', '--hard', earlier);
    const replacement = await fixture.commitFile(worker.name, 'replacement.txt', 'replacement\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(discarded)).toBe(false);
    expect(isAncestorOfLeader(replacement)).toBe(!dropped);
    if (dropped) expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    else expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it.each([
    ['merges the replacement after a reset to an amended commit', '', true],
    ['merges the replacement after two resets to amended commits', 'twice', true],
    ['holds the replacement when the leader had merged the amended commit and dropped it', 'dropped', false],
    ['holds the replacement after a reset to a foreign commit', 'foreign', false],
    ['holds the replacement after a reset to a commit made on a foreign one', 'on foreign', false],
  ])('%s', async (_name, step, merges) => {
    const teamName = `pending-amended-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    const wt = worker.worktreePath;
    await fixture.commitFile(worker.name, 'saved.txt', 'saved\n');
    await registerAndStop({ ...config, drainTimeoutMs: 0 }, worker.name, base);
    git(wt, 'commit', '-q', '--amend', '-m', 'Amended work');
    let target = git(wt, 'rev-parse', 'HEAD');
    if (step === 'twice') {
      await fixture.commitFile(worker.name, 'first.txt', 'first\n');
      git(wt, 'reset', '-q', '--hard', target);
      git(wt, 'commit', '-q', '--amend', '-m', 'Amended work again');
      target = git(wt, 'rev-parse', 'HEAD');
    }
    if (step === 'dropped') {
      git(repoRoot, 'merge', '-q', '--no-ff', '--no-edit', target);
      git(repoRoot, 'reset', '-q', '--hard', base);
    }
    const discarded = await fixture.commitFile(worker.name, 'discarded.txt', 'discarded\n');
    if (step.includes('foreign')) {
      createConflictingForeignBranch(repoRoot, base);
      target = git(repoRoot, 'rev-parse', 'foreign');
      git(wt, 'reset', '-q', '--hard', target);
      if (step === 'on foreign') {
        target = await fixture.commitFile(worker.name, 'on-foreign.txt', 'on foreign\n');
        await fixture.commitFile(worker.name, 'discarded-too.txt', 'discarded\n');
      }
    }
    git(wt, 'reset', '-q', '--hard', target);
    const replacement = await fixture.commitFile(worker.name, 'replacement.txt', 'replacement\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(discarded)).toBe(false);
    expect(isAncestorOfLeader(replacement)).toBe(merges);
    expect(drained.unmerged).toHaveLength(merges ? 0 : 1);
  }, 30_000);

  it('keeps the pending base through an active conflicting rebase so an abort still merges', async () => {
    const teamName = `pending-abort-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await registerAndStop(config, worker.name, base);
    const saved = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    createConflictingForeignBranch(repoRoot, base);
    expect(() => git(worker.worktreePath, 'rebase', 'foreign')).toThrow();

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 2; poll += 1) await successor.pollOnce();
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);

    git(worker.worktreePath, 'rebase', '--abort');
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(saved)).toBe(true);
    expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it('merges a rebase that lands on the leader after a pending base was kept through the conflict', async () => {
    const teamName = `pending-lands-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await registerAndStop(config, worker.name, base);
    await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'shared.txt'), 'leader\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    expect(() => git(worker.worktreePath, 'rebase', fixture.leaderBranch)).toThrow();

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    await successor.pollOnce();
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);

    writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
    git(worker.worktreePath, 'add', 'shared.txt');
    git(worker.worktreePath, 'rebase', '--continue');
    const resolved = fixture.getBranchSha(worker.branch);
    for (let poll = 0; poll < 4; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(resolved)).toBe(true);
    expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it('keeps the pending base across an owner restart while the rebase stays active', async () => {
    const teamName = `pending-restart-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, config } = await setup(teamName);
    await registerAndStop(config, worker.name, base);
    const saved = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    createConflictingForeignBranch(repoRoot, base);
    expect(() => git(worker.worktreePath, 'rebase', 'foreign')).toThrow();

    const middle = await startMergeOrchestrator(config);
    active = middle;
    await middle.registerWorker(worker.name, base);
    await middle.pollOnce();
    expect(pendingBases(repoRoot, teamName)[worker.name]?.baseSha).toBe(base);
    await middle.drainAndStop({ handOff: true });
    active = undefined;

    const last = await startMergeOrchestrator(config);
    active = last;
    await last.registerWorker(worker.name, base);
    await last.pollOnce();
    git(worker.worktreePath, 'rebase', '--abort');
    for (let poll = 0; poll < 3; poll += 1) await last.pollOnce();
    const drained = await last.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(saved)).toBe(true);
    expect(drained.unmerged).toEqual([]);
  }, 30_000);
});
