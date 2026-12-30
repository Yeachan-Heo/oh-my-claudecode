import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { createResetReplayHelpers } from './helpers/reset-replay-fixture.js';

describe('auto-merge reset after a receiver publication', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, installGitHook, events } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  const {
    withdrawReceiverPublication,
    pruneCommit,
    advanceLeader,
    leaveUnconfirmedReceiverPublication,
    leaveLeaderResetByHook,
    undoPublicationContainingEarlierTip,
    undoAndRewriteOwnPublication,
  } = createResetReplayHelpers({
    get fixture() { return fixture; },
    get config() { return config; },
    start, drain, ancestryStatus, installGitHook, events,
  });

  it('publishes new work when the commits of an unconfirmed publication were pruned', async () => {
    const { handle, receiver, receiverSha, before } = await leaveUnconfirmedReceiverPublication();
    git(receiver.worktreePath, 'reset', '--hard', before);
    pruneCommit(receiverSha, before);
    const replacement = await fixture.commitFile(receiver.name, 'replacement.txt', 'new work\n');
    for (let poll = 0; poll < 5; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(replacement)).toBe(0);
    expect(existsSync(join(config.repoRoot, 'receiver.txt'))).toBe(false);
  });

  it('does not revive an unconfirmed receiver publication from an older pending fan-out', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha, before } = await leaveUnconfirmedReceiverPublication();
    git(receiver.worktreePath, 'checkout', '--', 'README.md');

    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(before);
    expect(fixture.getBranchSha(receiver.branch)).toBe(receiverSha);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
    expect(events().filter((event) => event.type === 'merge_succeeded' && event.worker === receiver.name)).toHaveLength(0);
  });

  it('does not revive an unconfirmed receiver publication from an older pending fan-out after a restart', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha, before } = await leaveUnconfirmedReceiverPublication();
    await drain(handle);
    git(receiver.worktreePath, 'checkout', '--', 'README.md');

    const restarted = await start();
    await restarted.registerWorker(fixture.workers[0].name);
    await restarted.registerWorker(receiver.name);
    for (let poll = 0; poll < 6; poll += 1) await restarted.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(before);
    expect(fixture.getBranchSha(receiver.branch)).toBe(receiverSha);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
    expect(events().filter((event) => event.type === 'merge_succeeded' && event.worker === receiver.name)).toHaveLength(0);
  });

  it('records a publication confirmed on a later poll so copied withdrawn work is not republished', async () => {
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const workerSha = await fixture.commitFile(worker.name, 'old.txt', 'old worker\n');
    await handle.pollOnce();
    expect(ancestryStatus(workerSha)).toBe(0);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    rmSync(hook, { force: true });
    git(repoRoot, 'checkout', leaderBranch);
    await handle.pollOnce();
    expect(events().filter((event) => event.type === 'merge_succeeded' && event.worker === worker.name)).toHaveLength(1);

    git(repoRoot, 'reset', '--hard', base);
    git(worker.worktreePath, 'reset', '--hard', base);
    await handle.pollOnce();
    writeFileSync(join(worker.worktreePath, 'old.txt'), 'old worker\n');
    git(worker.worktreePath, 'add', '--', 'old.txt');
    git(worker.worktreePath, 'commit', '-m', 'copy the old worker change');
    const copied = fixture.getBranchSha(worker.branch);
    expect(copied).not.toBe(workerSha);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(ancestryStatus(copied)).toBe(1);
    expect(existsSync(join(repoRoot, 'old.txt'))).toBe(false);
  });
  it('holds a second worker carrying a publication the post-merge hook reset', async () => {
    const { repoRoot, leaderBranch, base, handle, second, firstSha } = await leaveLeaderResetByHook();

    git(second.worktreePath, 'reset', '--hard', firstSha);
    await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
  });

  it('holds a second worker carrying the reset publication after a restart', async () => {
    const { repoRoot, leaderBranch, base, handle, second, firstSha } = await leaveLeaderResetByHook();
    await drain(handle);

    git(second.worktreePath, 'reset', '--hard', firstSha);
    const restarted = await start();
    await restarted.registerWorker(second.name, base);
    await restarted.registerWorker(fixture.workers[0].name, base);
    await restarted.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
  });

  it('holds a second worker with a copy of a publication the post-merge hook reset', async () => {
    const { repoRoot, leaderBranch, base, handle, second, firstSha } = await leaveLeaderResetByHook();

    writeFileSync(join(second.worktreePath, 'withdrawn.txt'), 'work\n');
    git(second.worktreePath, 'add', '--', 'withdrawn.txt');
    git(second.worktreePath, 'commit', '-m', 'copy the reset worker change');
    expect(fixture.getBranchSha(second.branch)).not.toBe(firstSha);
    await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
  });

  it('keeps the fence when the recorded withdrawal base is unreadable', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha, leader, base } = await withdrawReceiverPublication();
    await drain(handle);
    const persistedPath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const persisted = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      withdrawnShas: { workers: Record<string, unknown> };
    };
    const record = persisted.withdrawnShas.workers[receiver.name] as { tip: string; base: string };
    persisted.withdrawnShas.workers[receiver.name] = { ...record, base: '0'.repeat(receiverSha.length) };
    writeFileSync(persistedPath, JSON.stringify(persisted));
    git(receiver.worktreePath, 'reset', '--hard', leader);
    const leader2 = advanceLeader('leader-2.txt', 'leader advanced\n');
    const after = await fixture.commitFile(receiver.name, 'after-replacement.txt', 'replacement work\n');

    const restarted = await start();
    await restarted.registerWorker(receiver.name, base);
    await restarted.registerWorker(fixture.workers[0].name);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(leader2);
    expect(ancestryStatus(after)).toBe(1);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: receiver.name, reason: 'worker-base-unknown' }],
    });
  });
  it('keeps an earlier merged tip recorded when an exempt publication containing it is undone', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, worker, earlier, later, leaderBeforeEarlier } = await undoPublicationContainingEarlierTip();

    git(repoRoot, 'reset', '--hard', leaderBeforeEarlier);
    git(worker.worktreePath, 'rebase', leaderBranch);
    const copied = fixture.getBranchSha(worker.branch);
    expect(copied).not.toBe(later);
    for (let poll = 0; poll < 4; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(leaderBeforeEarlier);
    expect(existsSync(join(repoRoot, 'a.txt'))).toBe(false);
    expect(existsSync(join(repoRoot, 'b.txt'))).toBe(false);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/').split('\n').some((ref) => ref.endsWith(`/${earlier}`))).toBe(true);
  }, 30_000);

  it('keeps an earlier merged tip recorded when an exempt publication containing it is undone after a restart', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, worker, base, earlier, later, leaderBeforeEarlier } = await undoPublicationContainingEarlierTip();
    await drain(handle);

    git(repoRoot, 'reset', '--hard', leaderBeforeEarlier);
    git(worker.worktreePath, 'rebase', leaderBranch);
    const copied = fixture.getBranchSha(worker.branch);
    expect(copied).not.toBe(later);
    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    for (let poll = 0; poll < 4; poll += 1) await restarted.pollOnce();

    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(leaderBeforeEarlier);
    expect(existsSync(join(repoRoot, 'a.txt'))).toBe(false);
    expect(existsSync(join(repoRoot, 'b.txt'))).toBe(false);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/').split('\n').some((ref) => ref.endsWith(`/${earlier}`))).toBe(true);
  }, 30_000);

  it('keeps a recorded tip that is an ancestor of an owner-exempt record', async () => {
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'leader before exempt');
    const leaderSha = fixture.getBranchSha(leaderBranch);
    const ancestor = await fixture.commitFile(worker.name, 'a.txt', 'A\n');
    await fixture.commitFile(worker.name, 'b.txt', 'B\n');

    const hook = installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${leaderSha}`);
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(leaderSha);
    rmSync(hook, { force: true });

    // Clear the withdrawal fences and publish the ancestor as non-exempt work.
    await handle.unregisterWorker(worker.name);
    git(worker.worktreePath, 'reset', '--hard', ancestor);
    await handle.registerWorker(worker.name, base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(ancestor)).toBe(0);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/').split('\n').some((ref) => ref.endsWith(`/${ancestor}`))).toBe(true);

    // A later reset and rewrite must keep the ancestor out.
    git(repoRoot, 'reset', '--hard', leaderSha);
    git(worker.worktreePath, 'rebase', leaderBranch);
    const copied = fixture.getBranchSha(worker.branch);
    expect(copied).not.toBe(ancestor);
    await handle.unregisterWorker(worker.name);
    await handle.registerWorker(worker.name, leaderSha);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(leaderSha);
    expect(existsSync(join(repoRoot, 'a.txt'))).toBe(false);
  }, 30_000);
  it('publishes a rewritten copy of its own undone work after a blocked attempt and a restart', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, worker, undone } = await undoAndRewriteOwnPublication();
    const leader = advanceLeader('leader-2.txt', 'leader advanced\n');
    git(worker.worktreePath, 'rebase', leaderBranch);
    const copied = fixture.getBranchSha(worker.branch);
    expect(copied).not.toBe(undone);

    // The withdrawal fence is cleared, but a lock on the leader ref keeps the replacement from landing.
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    writeFileSync(lock, '');
    await handle.pollOnce();
    await drain(handle);
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    rmSync(lock);

    const restarted = await start();
    await restarted.registerWorker(worker.name, leader);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();

    expect(ancestryStatus(copied)).toBe(0);
    expect(existsSync(join(repoRoot, 'own.txt'))).toBe(true);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  }, 30_000);

  it('does not restore the exemption after a restart once the leader had the undone work', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, worker, base, undone } = await undoAndRewriteOwnPublication();
    // The user merges the work by hand, and removes it again after the service saw it on the leader.
    git(repoRoot, 'merge', '--no-ff', '--no-edit', undone);
    await handle.pollOnce();
    await drain(handle);
    git(repoRoot, 'reset', '--hard', base);
    const leader = advanceLeader('leader-2.txt', 'leader advanced\n');
    git(worker.worktreePath, 'rebase', leaderBranch);
    const copied = fixture.getBranchSha(worker.branch);
    expect(copied).not.toBe(undone);

    const restarted = await start();
    await restarted.registerWorker(worker.name, leader);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();

    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(existsSync(join(repoRoot, 'own.txt'))).toBe(false);
  }, 30_000);

  it('ends the exemption when the undone work is restored while newer work of its owner is blocked', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, worker, base, undone } = await undoAndRewriteOwnPublication();
    git(repoRoot, 'merge', '--no-ff', '--no-edit', undone);
    const restored = fixture.getBranchSha(leaderBranch);
    await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    writeFileSync(lock, '');
    await handle.pollOnce();
    await drain(handle);
    expect(fixture.getBranchSha(leaderBranch)).toBe(restored);
    rmSync(lock);

    git(repoRoot, 'reset', '--hard', base);
    const leader = advanceLeader('leader-2.txt', 'leader advanced\n');
    git(worker.worktreePath, 'rebase', leaderBranch);
    const copied = fixture.getBranchSha(worker.branch);
    const restarted = await start();
    await restarted.registerWorker(worker.name, leader);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();

    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(existsSync(join(repoRoot, 'own.txt'))).toBe(false);
  }, 30_000);

  it('ends the exemption when the undone work is restored as a copied commit while newer work of its owner is blocked', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, worker, base, undone } = await undoAndRewriteOwnPublication();
    advanceLeader('leader-copy.txt', 'leader before copy\n');
    git(repoRoot, 'cherry-pick', undone);
    const restored = fixture.getBranchSha(leaderBranch);
    expect(restored).not.toBe(undone);
    expect(ancestryStatus(undone)).toBe(1);
    await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    writeFileSync(lock, '');
    await handle.pollOnce();
    await drain(handle);
    expect(fixture.getBranchSha(leaderBranch)).toBe(restored);
    rmSync(lock);

    git(repoRoot, 'reset', '--hard', base);
    const leader = advanceLeader('leader-2.txt', 'leader advanced\n');
    git(worker.worktreePath, 'rebase', leaderBranch);
    const copied = fixture.getBranchSha(worker.branch);
    const restarted = await start();
    await restarted.registerWorker(worker.name, leader);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();

    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(existsSync(join(repoRoot, 'own.txt'))).toBe(false);
  }, 30_000);

  it('keeps the exemption for a partial copied restoration and clears it once the rest is copied', async () => {
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    const undone = await fixture.commitFile(worker.name, 'second.txt', 'second\n');
    const hook = installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${base}`);
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    rmSync(hook, { force: true });
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const savedOwner = (): string | undefined => {
      const saved = JSON.parse(readFileSync(statePath, 'utf-8')) as {
        withdrawnTipOwners?: { tips?: Record<string, string> };
      };
      return saved.withdrawnTipOwners?.tips?.[undone];
    };

    advanceLeader('leader-copy.txt', 'leader before partial copy\n');
    git(repoRoot, 'cherry-pick', first);
    await handle.pollOnce();
    expect(savedOwner()).toBe(worker.name);

    git(repoRoot, 'cherry-pick', undone);
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    writeFileSync(lock, '');
    await handle.pollOnce();
    await drain(handle);
    rmSync(lock, { force: true });
    expect(savedOwner()).toBeUndefined();
  }, 30_000);
});
