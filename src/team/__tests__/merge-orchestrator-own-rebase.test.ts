// A worker rebased between two owners: its own commits must stay mergeable, and a leader commit it took that was
// dropped since must stay out, also when Git has expired a part of the reflog.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

  /** The previous owner merges a commit of the worker and stops. Returns the leader tip, which the worker then has as well. */
  async function integrate(config: OrchestratorConfig, worker: GitFixture['workers'][number]): Promise<string> {
    const base = fixture.getBranchSha(fixture.leaderBranch);
    await fixture.commitFile(worker.name, 'integrated.txt', 'integrated\n');
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(unmerged).toEqual([]);
    return fixture.getBranchSha(fixture.leaderBranch);
  }

  function removeLeaderReflog(repoRoot: string): void {
    const reported = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(reported) ? reported : join(repoRoot, reported), { force: true });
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

  it.each([
    ['reset to it', ['reset', '-q', '--hard']],
    ['fast-forwarded to it', ['merge', '-q', '--ff-only']],
    ['cherry-picked it as a fast-forward', ['cherry-pick', '--ff']],
    ['moved its branch to it', ['checkout', '-q', '-B', '<branch>']],
  ])('keeps a dropped leader commit out without a leader reflog when the worker %s', async (_name, move) => {
    const { repoRoot, worker, config } = await setup(`move-dropped-${randomUUID().slice(0, 12)}`);
    const saved = await integrate(config, worker);
    // Git only fast-forwards a cherry-pick when HEAD is the parent of the commit.
    if (move[0] === 'cherry-pick') git(worker.worktreePath, 'merge', '-q', '--ff-only', saved);
    takeDroppedCommit(repoRoot, saved, worker.worktreePath, ...move.map((part) => (part === '<branch>' ? worker.branch : part)));
    await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    removeLeaderReflog(repoRoot);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(saved);
    expect(unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([
    ['reset to the current leader', false],
    ['reset to a dropped leader commit and back to its own commit', true],
  ])('merges a worker without a leader reflog that %s', async (_name, tookDropped) => {
    const { repoRoot, worker, config } = await setup(`move-known-${randomUUID().slice(0, 12)}`);
    const saved = await integrate(config, worker);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    if (tookDropped) takeDroppedCommit(repoRoot, saved, worker.worktreePath, 'reset', '-q', '--hard');
    git(worker.worktreePath, 'reset', '-q', '--hard', tookDropped ? own : saved);
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    removeLeaderReflog(repoRoot);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
  }, 30_000);

  it('keeps a dropped leader commit out when Git rewrote the reflog around the expired start of the rebase', async () => {
    const { repoRoot, worker, config } = await setup(`rebase-rewritten-${randomUUID().slice(0, 12)}`);
    const saved = await integrate(config, worker);
    await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    takeDroppedCommit(repoRoot, saved, worker.worktreePath, 'rebase', '-q');
    git(repoRoot, ...expireUnreachable);
    git(repoRoot, ...expireUnreachable, '--rewrite');
    const log = readFileSync(headReflogPath(worker.worktreePath), 'utf-8');
    expect(log).not.toContain('(start)');
    expect(log).toContain('(pick)');
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([[3, 1], [3, 2], [4, 1]])('merges %i workers that each made %i commits before one poll', async (count, commits) => {
    const { base, config } = await setup(`fan-out-${randomUUID().slice(0, 12)}`, count);
    const handle = active = await startMergeOrchestrator(config);
    for (const worker of fixture.workers) await handle.registerWorker(worker.name, base);
    for (const worker of fixture.workers) {
      for (let n = 1; n <= commits; n += 1) await fixture.commitFile(worker.name, `${worker.name}-${n}.txt`, `${worker.name} ${n}\n`);
    }
    for (let i = 0; i < count + 2; i += 1) await handle.pollOnce();
    const files = git(config.repoRoot, 'ls-tree', '--name-only', config.leaderBranch).split('\n');
    expect(files).toEqual(expect.arrayContaining(fixture.workers.map((worker) => `${worker.name}-${commits}.txt`)));
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  }, 60_000);

  it.each([['--soft'], ['--hard']])('merges a worker without a leader reflog that rebased onto the current leader and ran reset %s', async (mode) => {
    const { repoRoot, worker, config } = await setup(`rebase-reset-${randomUUID().slice(0, 12)}`);
    await integrate(config, worker);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-q', '-m', 'leader work');
    const saved = fixture.getBranchSha(fixture.workers[0]!.branch);
    await fixture.commitFile(worker.name, 'one.txt', 'one\n');
    await fixture.commitFile(worker.name, 'two.txt', 'two\n');
    git(worker.worktreePath, 'rebase', '-q', fixture.leaderBranch);
    git(worker.worktreePath, 'reset', '-q', mode, 'HEAD~1');
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    removeLeaderReflog(repoRoot);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
  }, 30_000);

  it.each([
    ['ran reset --soft', [['--soft', 'HEAD~1']]],
    ['went back and then reset to the dropped commit', [['--hard', '<own>'], ['--hard', '<dropped>']]],
    ['went back and then reset to the rebased tip', [['--hard', '<own>'], ['--hard', '<rebased>']]],
  ])('keeps a dropped leader commit out without a leader reflog when the worker rebased onto it and %s', async (_name, resets) => {
    const { repoRoot, worker, config } = await setup(`rebase-dropped-${randomUUID().slice(0, 12)}`);
    const saved = await integrate(config, worker);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    takeDroppedCommit(repoRoot, saved, worker.worktreePath, 'rebase', '-q');
    const rebased = fixture.getBranchSha(worker.branch);
    const shas: Record<string, string> = { '<own>': own, '<rebased>': rebased, '<dropped>': git(repoRoot, 'rev-parse', `${rebased}~1`) };
    for (const [mode, target] of resets) git(worker.worktreePath, 'reset', '-q', mode!, shas[target!] ?? target!);
    await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    removeLeaderReflog(repoRoot);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([
    ['and commits', [], false],
    ['and runs reset --soft', ['reset', '-q', '--soft', 'HEAD~1'], false],
    ['but returns to its own commit', ['reset', '-q', '--hard', '<own>'], true],
  ] as [string, string[], boolean][])('without a leader reflog, checks a reset to a dropped leader commit inside a rebase when the worker finishes it %s', async (_name, after, merges) => {
    const { repoRoot, worker, config } = await setup(`exec-reset-${randomUUID().slice(0, 12)}`);
    const saved = await integrate(config, worker);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    for (const name of ['removed.txt', 'removed-too.txt']) {
      writeFileSync(join(repoRoot, name), 'removed leader work\n');
      git(repoRoot, 'add', name);
      git(repoRoot, 'commit', '-qm', 'leader commit later removed');
    }
    git(worker.worktreePath, 'rebase', '-q', '--force-rebase', '--exec', `git reset -q --hard ${fixture.leaderBranch}`, saved);
    git(repoRoot, 'reset', '-q', '--hard', saved);
    if (after.length > 0) git(worker.worktreePath, ...after.map((part) => (part === '<own>' ? own : part)));
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    removeLeaderReflog(repoRoot);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(isAncestorOfLeader(tip)).toBe(merges);
    expect(unmerged).toEqual(merges ? [] : [{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([
    ['runs reset --hard HEAD', false, true],
    ['stashes its edits', false, true],
    ['runs reset --hard HEAD and then resets to a dropped leader commit', true, false],
  ])('after amending an unmerged saved tip, handles a worker that %s', async (name, takesDropped, merges) => {
    const { repoRoot, base, worker, config } = await setup(`amend-noop-${randomUUID().slice(0, 12)}`);
    await fixture.commitFile(worker.name, 'worker.txt', 'saved\n');
    await saveUnmergedTip(config, worker.name, base);
    amendsWorkerTip(worker, 'amended');
    if (name === 'stashes its edits') {
      writeFileSync(join(worker.worktreePath, 'worker.txt'), 'unfinished\n');
      git(worker.worktreePath, 'stash', '-q');
    } else {
      git(worker.worktreePath, 'reset', '-q', '--hard', 'HEAD');
    }
    if (takesDropped) takeDroppedCommit(repoRoot, base, worker.worktreePath, 'reset', '-q', '--hard');
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(isAncestorOfLeader(tip)).toBe(merges);
    expect(unmerged).toEqual(merges ? [] : [{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([
    ['force-rebases onto its saved tip', ['--force-rebase', '<saved>'], [], true, false],
    ['force-rebases onto its saved tip, without a leader reflog', ['--force-rebase', '<saved>'], [], false, false],
    ['force-rebases with a step that resets to the same commit', ['--force-rebase', '--exec', 'git reset -q --hard HEAD', '<saved>'], [], false, false],
    ['force-rebases onto its saved tip twice', ['--force-rebase', '<saved>'], ['rebase', '-q', '--force-rebase', '<saved>'], false, false],
    ['force-rebases, then returns to its own commit', ['--force-rebase', '<saved>'], ['reset', '-q', '--hard', '<own>'], false, true],
  ] as [string, string[], string[], boolean, boolean][])('after a reset to a leader commit that was dropped later, handles a worker that %s', async (_name, rebase, after, leaderReflog, merges) => {
    const { repoRoot, worker, config } = await setup(`reset-rebase-${randomUUID().slice(0, 12)}`);
    const saved = await integrate(config, worker);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    const fill = (args: string[]): string[] => args.map((arg) => ({ '<saved>': saved, '<own>': own })[arg] ?? arg);
    takeDroppedCommit(repoRoot, saved, worker.worktreePath, 'reset', '-q', '--hard');
    await fixture.commitFile(worker.name, 'next.txt', 'next\n');
    git(worker.worktreePath, 'rebase', '-q', ...fill(rebase));
    if (after.length > 0) git(worker.worktreePath, ...fill(after));
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    if (!leaderReflog) removeLeaderReflog(repoRoot);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(isAncestorOfLeader(tip)).toBe(merges);
    expect(unmerged).toEqual(merges ? [] : [{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('merges a worker whose rebase ran reset --soft on its own commits', async () => {
    const { repoRoot, worker, config } = await setup(`exec-own-${randomUUID().slice(0, 12)}`);
    const saved = await integrate(config, worker);
    await fixture.commitFile(worker.name, 'one.txt', 'one\n');
    await fixture.commitFile(worker.name, 'two.txt', 'two\n');
    git(worker.worktreePath, 'rebase', '-q', '--force-rebase', '--exec', 'git reset -q --soft HEAD~1 && git commit -q -m squashed', saved);
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    removeLeaderReflog(repoRoot);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
  }, 30_000);

  it.each([
    ['rebased onto a leader commit that was dropped', 'dropped', false],
    ['only committed', 'none', true],
    ['rebased onto the current leader', 'current', true],
  ])('after the saved tip of a crashed merge was integrated by hand, handles a worker that %s', async (_name, target, merges) => {
    const { repoRoot, base, worker, config } = await setup(`integrated-retired-${randomUUID().slice(0, 12)}`);
    const integrated = await fixture.commitFile(worker.name, 'worker.txt', 'integrated\n');
    git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'merge the worker by hand', worker.branch);
    const leader = fixture.getBranchSha(fixture.leaderBranch);
    await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    if (target === 'dropped') takeDroppedCommit(repoRoot, leader, worker.worktreePath, 'rebase', '-q');
    if (target === 'current') git(worker.worktreePath, 'rebase', '-q', fixture.leaderBranch);
    const tip = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);
    const stateDir = join(repoRoot, '.omc', 'state', 'team', config.teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: integrated },
      verified: {
        instanceId: config.instanceId, leaderBranch: fixture.leaderBranch, bases: {},
        retiredBases: { [worker.name]: { baseSha: base, originalSha: integrated, ontoSha: base, kind: 'merge' } },
      },
    }));
    const successor = active = await startMergeOrchestrator(config);
    await successor.registerWorker(worker.name);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const { unmerged } = await successor.drainAndStop();
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(isAncestorOfLeader(tip)).toBe(merges);
    expect(unmerged).toEqual(merges ? [] : [{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  function interactiveRebase(cwd: string, upstream: string, todoText: string, todoDir: string): void {
    mkdirSync(todoDir, { recursive: true });
    const todo = join(todoDir, `todo-${randomUUID()}`);
    writeFileSync(todo, todoText);
    execFileSync('git', ['rebase', '-i', upstream], {
      cwd,
      env: { ...process.env, GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: `cp '${todo}'` },
      stdio: 'pipe',
    });
  }

  it('holds a worker whose interactive rebase reset to a dropped leader commit when the leader reflog expired', async () => {
    const { repoRoot, worker, config } = await setup(`todo-reset-dropped-${randomUUID().slice(0, 12)}`);
    writeFileSync(join(repoRoot, 'basefile.txt'), 'base\n');
    git(repoRoot, 'add', 'basefile.txt');
    git(repoRoot, 'commit', '-qm', 'base');
    git(worker.worktreePath, 'reset', '-q', '--hard', fixture.leaderBranch);
    const saved = await integrate(config, worker);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'leader commit later removed');
    const dropped = fixture.getBranchSha(fixture.leaderBranch);
    interactiveRebase(worker.worktreePath, saved, `reset ${dropped}\npick ${own} own\n`, join(repoRoot, '.omc'));
    expect(readFileSync(headReflogPath(worker.worktreePath), 'utf-8')).toMatch(/\(reset\): '/);
    await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    git(repoRoot, 'reset', '-q', '--hard', saved);
    git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(saved);
    expect(unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([
    ['holds', 'a leader commit that was dropped since', true, false],
    ['merges', 'a commit that the leader still has', false, true],
  ])('%s a worker whose rebase todo merged %s', async (_result, _name, drop, merges) => {
    const { repoRoot, worker, config } = await setup(`todo-merge-${randomUUID().slice(0, 12)}`);
    git(worker.worktreePath, 'reset', '-q', '--hard', fixture.leaderBranch);
    const saved = await integrate(config, worker);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'newer leader commit');
    const newer = fixture.getBranchSha(fixture.leaderBranch);
    interactiveRebase(worker.worktreePath, saved, `pick ${own} own\nmerge ${newer} # newer leader work\n`, join(repoRoot, '.omc'));
    expect(git(worker.worktreePath, 'rev-list', '--merges', `${saved}..HEAD`)).not.toBe('');
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    if (drop) {
      git(repoRoot, 'reset', '-q', '--hard', saved);
      git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);
    }
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(!drop);
    expect(isAncestorOfLeader(tip)).toBe(merges);
    expect(unmerged).toEqual(merges ? [] : [{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('merges a --rebase-merges rebase between two owners', async () => {
    const { repoRoot, base, worker, config } = await setup(`rebase-merges-${randomUUID().slice(0, 12)}`);
    await fixture.commitFile(worker.name, 'w1.txt', 'w1\n');
    git(worker.worktreePath, 'checkout', '-qb', 'worker-side');
    await fixture.commitFile(worker.name, 'side.txt', 'side\n');
    git(worker.worktreePath, 'checkout', '-q', worker.branch);
    await fixture.commitFile(worker.name, 'w2.txt', 'w2\n');
    git(worker.worktreePath, 'merge', '-q', '--no-ff', '-m', 'worker merge', 'worker-side');
    await saveUnmergedTip(config, worker.name, base);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    git(worker.worktreePath, 'rebase', '-q', '--rebase-merges', fixture.leaderBranch);
    const log = readFileSync(headReflogPath(worker.worktreePath), 'utf-8');
    expect(log).toContain('(reset)');
    expect(log).toMatch(/rebase(?: \([^)]*\))?: worker merge/);
    const tip = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(tip)).toBe(true);
  }, 30_000);

  it('merges an interactive rebase that resets to the worker own commit between two owners', async () => {
    const { repoRoot, base, worker, config } = await setup(`reset-own-commit-${randomUUID().slice(0, 12)}`);
    await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    await saveUnmergedTip(config, worker.name, base);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    await fixture.commitFile(worker.name, 'dropped-in-rebase.txt', 'dropped\n');
    const dropped = fixture.getBranchSha(worker.branch);
    interactiveRebase(worker.worktreePath, base, `reset ${own}\n`, join(repoRoot, '.omc'));
    expect(readFileSync(headReflogPath(worker.worktreePath), 'utf-8')).toMatch(/\(reset\): '/);
    const { unmerged } = await runSuccessor(config, worker.name, base);
    expect(unmerged).toEqual([]);
    expect(isAncestorOfLeader(own)).toBe(true);
    expect(isAncestorOfLeader(dropped)).toBe(false);
  }, 30_000);

  it('merges a worker that ran git pull --rebase with a conflict and continued it between two owners', async () => {
    const { repoRoot, worker, config } = await setup(`pull-rebase-conflict-${randomUUID().slice(0, 12)}`);
    const cwd = worker.worktreePath;
    const body = (value: string): string => `one\ntwo\nconst limit = ${value};\nfour\nfive\n`;
    writeFileSync(join(repoRoot, 'x.ts'), body('1'));
    git(repoRoot, 'add', 'x.ts');
    git(repoRoot, 'commit', '-qm', 'base x');
    git(cwd, 'reset', '-q', '--hard', fixture.leaderBranch);
    const startBase = fixture.getBranchSha(fixture.leaderBranch);
    const first = active = await startMergeOrchestrator(config);
    await first.registerWorker(worker.name, startBase);
    await fixture.commitFile(worker.name, 'worker.txt', 'merged by the first owner\n');
    await first.pollOnce();
    await first.drainAndStop({ handOff: true } as never);
    active = undefined;
    await fixture.commitFile(worker.name, 'one.txt', 'one\n');
    writeFileSync(join(cwd, 'x.ts'), body('3'));
    git(cwd, 'add', 'x.ts');
    git(cwd, 'commit', '-qm', 'conflict');
    await fixture.commitFile(worker.name, 'three.txt', 'three\n');
    writeFileSync(join(repoRoot, 'x.ts'), body('2'));
    writeFileSync(join(repoRoot, 'leader-new.txt'), 'leader work\n');
    git(repoRoot, 'add', 'x.ts', 'leader-new.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    expect(() => git(cwd, 'pull', '--rebase', '.', fixture.leaderBranch)).toThrow();
    writeFileSync(join(cwd, 'x.ts'), body('3'));
    git(cwd, 'add', 'x.ts');
    git(cwd, 'rebase', '--continue');
    await fixture.commitFile(worker.name, 'last.txt', 'last\n');
    expect(readFileSync(headReflogPath(cwd), 'utf-8')).toMatch(/pull --rebase .*\(pick\)/);
    const { unmerged } = await runSuccessor(config, worker.name, startBase);
    expect(unmerged).toEqual([]);
    expect(git(repoRoot, 'ls-tree', '--name-only', fixture.leaderBranch).split('\n')).toContain('last.txt');
  }, 30_000);

  it('holds a worker after a pull --rebase rebase that resets to a dropped leader commit', async () => {
    const { repoRoot, worker, config } = await setup(`pull-rebase-reset-dropped-${randomUUID().slice(0, 12)}`);
    git(worker.worktreePath, 'reset', '-q', '--hard', fixture.leaderBranch);
    const saved = await integrate(config, worker);
    const own = await fixture.commitFile(worker.name, 'own.txt', 'own\n');
    git(repoRoot, 'branch', 'before', saved);
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'leader commit later removed');
    const dropped = fixture.getBranchSha(fixture.leaderBranch);
    const todoDir = join(repoRoot, '.omc');
    mkdirSync(todoDir, { recursive: true });
    const todo = join(todoDir, `todo-pull-${randomUUID()}`);
    writeFileSync(todo, `reset ${dropped}\npick ${own} own\n`);
    execFileSync('git', ['pull', '--rebase=interactive', '.', 'before'], {
      cwd: worker.worktreePath,
      env: { ...process.env, GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: `cp '${todo}'` },
      stdio: 'pipe',
    });
    expect(readFileSync(headReflogPath(worker.worktreePath), 'utf-8')).toMatch(/pull --rebase=interactive .*\(reset\): '/);
    await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    git(repoRoot, 'reset', '-q', '--hard', saved);
    git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);
    const { unmerged } = await runSuccessor(config, worker.name, saved);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(saved);
    expect(unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);
});
