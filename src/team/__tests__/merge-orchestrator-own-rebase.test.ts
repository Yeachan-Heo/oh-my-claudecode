// A worker rebased between two owners: its own commits must stay mergeable, and a leader commit it took that was
// dropped since must stay out, also when Git has expired a part of the reflog.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('worker rebases between two owners', () => {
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

  async function setup(teamName: string, workerCount = 1) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount, teamName, keepLeaderBranchCheckedOut: true });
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

  async function runSuccessor(config: OrchestratorConfig, workerName: string, base: string) {
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(workerName, base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;
    return drained;
  }

  /** The worker moves onto a new leader commit, which the leader then drops. */
  function takeDroppedCommit(repoRoot: string, base: string, cwd: string, ...move: string[]): void {
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed leader work\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'leader commit later removed');
    git(cwd, ...move, fixture.getBranchSha(fixture.leaderBranch));
    git(repoRoot, 'reset', '-q', '--hard', base);
  }

  const expireUnreachable = ['reflog', 'expire', '--expire-unreachable=now', '--all'];

  it.each([
    ['the start of the rebase expired', false],
    ['the whole rebase expired after an amendment', true],
  ])('keeps a dropped leader commit out when %s', async (_name, amends) => {
    const { repoRoot, base, worker, config } = await setup(`rebase-expired-${randomUUID().slice(0, 12)}`);
    await saveUnmergedTip(config, worker.name, base);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    takeDroppedCommit(repoRoot, base, worker.worktreePath, 'rebase', '-q');
    if (amends) amendsWorkerTip(worker, 'amended');
    git(repoRoot, ...expireUnreachable);
    expect(readFileSync(headReflogPath(worker.worktreePath), 'utf-8')).not.toContain('(start)');
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('keeps a dropped leader commit out when the worker reset to it and rebased that onto its own new commit', async () => {
    const { repoRoot, base, worker, config } = await setup(`rebase-reset-${randomUUID().slice(0, 12)}`);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    const own = amendsWorkerTip(worker, 'amended');
    takeDroppedCommit(repoRoot, base, worker.worktreePath, 'reset', '-q', '--hard');
    git(worker.worktreePath, 'rebase', '-q', '--onto', own, base);
    expect(existsSync(join(worker.worktreePath, 'removed.txt'))).toBe(true);
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([
    ['', () => {}],
    [' after an amendment', () => { amendsWorkerTip(fixture.workers[0]!, 'amended'); }],
    [' after a stash', (cwd: string) => {
      writeFileSync(join(cwd, 'worker.txt'), 'draft\n');
      git(cwd, 'stash', '-q');
      amendsWorkerTip(fixture.workers[0]!, 'amended');
    }],
  ] as [string, (cwd: string) => void][])('merges a worker that rebased onto its own commit made after the saved tip%s', async (_name, before) => {
    const { repoRoot, base, worker, config } = await setup(`rebase-own-new-${randomUUID().slice(0, 12)}`);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    before(worker.worktreePath);
    const second = await fixture.commitFile(worker.name, 'second.txt', 'second\n');
    const third = await fixture.commitFile(worker.name, 'third.txt', 'third\n');
    git(worker.worktreePath, '-c', 'user.name=Rebased', 'rebase', '-q', '--force-rebase', second);
    expect(fixture.getBranchSha(worker.branch)).not.toBe(third);
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(fixture.getBranchSha(worker.branch))).toBe(true);
    expect(readFileSync(join(repoRoot, 'third.txt'), 'utf-8')).toBe('third\n');
  }, 30_000);

  it('merges a plain commit made after a rebase that was complete when the tip was saved', async () => {
    const { repoRoot, worker, config } = await setup(`rebase-complete-${randomUUID().slice(0, 12)}`);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader work\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'rebase', '-q', base);
    const saved = await saveUnmergedTip(config, worker.name, base);
    expect(readFileSync(headReflogPath(worker.worktreePath), 'utf-8')).toMatch(new RegExp(`${saved} .*rebase.*\\(pick\\)`));
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
  }, 30_000);

  it('merges a plain commit made after the previous owner rebased the worker onto another worker', async () => {
    const { base, worker, config } = await setup(`rebase-fan-out-${randomUUID().slice(0, 12)}`, 2);
    const peer = fixture.workers[1]!;
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker(worker.name, base);
    await first.registerWorker(peer.name, base);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    await fixture.commitFile(peer.name, 'peer.txt', 'peer\n');
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;
    const rebased = [worker, peer].filter(({ worktreePath }) => /rebase.*\(pick\)/.test(readFileSync(headReflogPath(worktreePath), 'utf-8')));
    expect(rebased).toHaveLength(1);
    const { name } = rebased[0]!;
    const tip = await fixture.commitFile(name, 'later.txt', 'later\n');
    const { unmerged } = await runSuccessor(config, name, base);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
  }, 30_000);
});
