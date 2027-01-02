import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cleanupTeamWorktrees } from '../git-worktree.js';
import { git, keptCommitRefsIn, removeKeptCommitRefs, useMergeFixture, withFailingGit } from './helpers/merge-fixture.js';

describe('auto-merge of a receiver that holds both sides of a removed delivery', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  const keptRefs = (): string[] => keptCommitRefsIn(config.repoRoot);

  function pruneUnreachable(): void {
    git(config.repoRoot, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
    git(config.repoRoot, 'prune', '--expire=now');
  }

  /** The service crashes after a delivery that joined new leader work and sender work. The leader then drops both. */
  async function removeBothSidesAfterCrash() {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader work\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'leader work');
    const leaderSha = fixture.getBranchSha(leaderBranch);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(ancestryStatus(senderSha)).toBe(0);
    rmSync(hook, { force: true });
    const crashed = readFileSync(statePath, 'utf-8');
    await drain(handle);
    writeFileSync(statePath, crashed);
    expect(Object.keys(JSON.parse(crashed).pendingFanOut.workers)).toEqual([sender.name]);

    git(receiver.worktreePath, 'rebase', leaderBranch);
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    return { sender, receiver, base, leaderSha, senderSha, receiverSha };
  }

  it.each(
    (['leader', 'sender'] as const).flatMap(restored => (['sender', 'receiver'] as const).flatMap(first => (
      [[false, false], [true, false], [true, true]].map(([withBase, again]) => [restored, first, withBase!, again!] as const)
    ))),
  )('waits for both sides when only the %s side is restored (%s registered first, startup base: %s, second restart: %s)', async (restored, first, withBase, again) => {
    const { repoRoot, leaderBranch } = config;
    const { sender, receiver, base, leaderSha, senderSha, receiverSha } = await removeBothSidesAfterCrash();
    const register = async () => {
      const handle = await start();
      for (const worker of first === 'sender' ? [sender, receiver] : [receiver, sender]) {
        await handle.registerWorker(worker.name, withBase ? base : undefined);
      }
      for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
      return handle;
    };
    let handle = await register();
    if (again) {
      await drain(handle);
      handle = await register();
    }
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);

    const [back, other, missing] = restored === 'leader'
      ? [leaderSha, senderSha, 'sender.txt'] : [senderSha, leaderSha, 'leader.txt'];
    git(repoRoot, 'reset', '--hard', back);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(repoRoot, missing))).toBe(false);

    git(repoRoot, 'merge', '--no-edit', other);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(receiverSha)).toBe(0);
  }, 30_000);

  it.each([
    ['with a poll in between', true, false, false, false],
    ['between two polls', false, false, false, false],
    ['while the leader moves on', false, true, false, false],
    ['while the service is down', false, false, true, false],
    ['while the service is down, and the restart cannot read the shared history', false, false, true, true],
  ])('publishes receiver work once the receiver drops both sides: %s', async (_name, polled, leaderMoves, again, unreadable) => {
    const { repoRoot } = config;
    const { sender, receiver, base, receiverSha } = await removeBothSidesAfterCrash();
    let handle = await start();
    await handle.registerWorker(receiver.name, base);
    await handle.registerWorker(sender.name, base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    if (again) await drain(handle);
    git(receiver.worktreePath, 'reset', '--hard', base);
    if (polled) await handle.pollOnce();
    git(receiver.worktreePath, 'cherry-pick', receiverSha);
    if (leaderMoves) {
      writeFileSync(join(repoRoot, 'later.txt'), 'later\n');
      git(repoRoot, 'add', 'later.txt');
      git(repoRoot, 'commit', '-m', 'later leader work');
    }
    if (again) {
      handle = await start();
      const register = () => handle.registerWorker(receiver.name, base);
      if (unreadable) await withFailingGit(repoRoot, 'merge-base --all', register);
      else await register();
    }
    const kept = fixture.getBranchSha(receiver.branch);
    for (let poll = 0; poll < 4; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(kept)).toBe(0);
    expect(existsSync(join(config.repoRoot, 'sender.txt'))).toBe(false);
    expect(existsSync(join(config.repoRoot, 'leader.txt'))).toBe(false);
  });

  it.each([false, true])('keeps a later leader commit out that was dropped after the receiver replaced both sides with it (restart: %s)', async (restart) => {
    const { repoRoot, leaderBranch } = config;
    const { sender, receiver, base, receiverSha } = await removeBothSidesAfterCrash();
    let handle = await start();
    await handle.registerWorker(receiver.name, base);
    await handle.registerWorker(sender.name, base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed leader work\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-m', 'leader work that is removed later');
    git(receiver.worktreePath, 'reset', '--hard', leaderBranch);
    git(receiver.worktreePath, 'cherry-pick', receiverSha);
    git(repoRoot, 'reset', '--hard', base);
    if (restart) {
      await drain(handle);
      handle = await start();
      await handle.registerWorker(receiver.name, base);
    }
    for (let poll = 0; poll < 4; poll += 1) await handle.pollOnce();

    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(ancestryStatus(fixture.getBranchSha(receiver.branch))).toBe(1);
  }, 30_000);

  it.each([false, true])('publishes receiver work after Git pruned the dropped sides (restart: %s)', async (restart) => {
    const { repoRoot } = config;
    const { sender, receiver, base, leaderSha, senderSha, receiverSha } = await removeBothSidesAfterCrash();
    let handle = await start();
    await handle.registerWorker(receiver.name, base);
    await handle.registerWorker(sender.name, base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    if (restart) await drain(handle);
    git(receiver.worktreePath, 'reset', '--hard', base);
    git(receiver.worktreePath, 'cherry-pick', receiverSha);
    git(sender.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'branch', '-D', 'parked');
    git(join(repoRoot, '.omc', 'team', config.teamName, 'merger'), 'checkout', '--detach', '--force', base);
    removeKeptCommitRefs(repoRoot);
    pruneUnreachable();
    for (const sha of [leaderSha, senderSha]) expect(() => git(repoRoot, 'cat-file', '-e', sha)).toThrow();
    if (restart) {
      handle = await start();
      await handle.registerWorker(receiver.name, base);
    }
    const kept = fixture.getBranchSha(receiver.branch);
    for (let poll = 0; poll < 5; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(kept)).toBe(0);
    expect(existsSync(join(repoRoot, 'sender.txt'))).toBe(false);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);
  });

  it.each([
    [false, 'receiver', false],
    [true, 'receiver', false],
    [false, 'receiver', true],
    [true, 'receiver', true],
    [false, 'sender', true],
    [true, 'sender', true],
  ])('does not publish the kept first commit of a removed delivery after its last commit became unreachable (restart: %s, held by the %s, refs refused: %s)', async (restart, holder, refused) => {
    const { repoRoot, leaderBranch } = config;
    const [sender, other] = fixture.workers;
    const [receiver, dropped] = holder === 'receiver' ? [other, sender] : [sender, other];
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    if (refused) {
      writeFileSync(join(dirname(hook), 'reference-transaction'), [
        '#!/bin/sh',
        '[ "$1" = prepared ] || exit 0',
        'while read -r old new ref; do case "$ref" in refs/omc/auto-merge/*) exit 1;; esac; done',
        '',
      ].join('\n'), { mode: 0o755 });
    }
    const first = await fixture.commitFile(sender.name, 'sender.txt', 'first\n');
    const last = await fixture.commitFile(sender.name, 'last.txt', 'last\n');
    await handle.pollOnce();
    expect(ancestryStatus(last)).toBe(0);
    rmSync(hook, { force: true });
    const crashed = readFileSync(statePath, 'utf-8');
    if (restart) {
      await drain(handle);
      writeFileSync(statePath, crashed);
    }

    git(receiver.worktreePath, 'reset', '--hard', first);
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver\n');
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    git(dropped.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'branch', '-D', 'parked');
    git(join(repoRoot, '.omc', 'team', config.teamName, 'merger'), 'checkout', '--detach', '--force', base);
    if (refused) {
      // Drop the merged-tip record too, so the refused kept-commit refs leave the commit unreachable.
      removeKeptCommitRefs(repoRoot);
    }
    pruneUnreachable();
    if (refused) {
      expect(keptRefs()).toEqual([]);
      expect(() => git(repoRoot, 'cat-file', '-e', last)).toThrow();
    }
    if (restart) {
      handle = await start();
      await handle.registerWorker(receiver.name, base);
      await handle.registerWorker(dropped.name, base);
    }
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(repoRoot, 'sender.txt'))).toBe(false);

    // Without that commit its work is published, and only commits the saved state names are still kept.
    git(receiver.worktreePath, 'reset', '--hard', base);
    // Without the pruned commit only a branch that the leader has completely is known to be free of it.
    if (refused) for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    git(receiver.worktreePath, 'cherry-pick', receiverSha);
    const kept = fixture.getBranchSha(receiver.branch);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(kept)).toBe(0);
    expect(existsSync(join(repoRoot, 'sender.txt'))).toBe(false);
    const { lastShas: _, ...state } = JSON.parse(readFileSync(statePath, 'utf-8'));
    const keptShas = keptRefs().map((ref) => ref.slice(ref.lastIndexOf('/') + 1));
    expect(keptShas.filter((sha) => !JSON.stringify(state).includes(sha))).toEqual([]);
  }, 30_000);

  it('removes the refs of kept commits with the worktrees of the team', async () => {
    const { repoRoot } = config;
    const { sender, receiver, base } = await removeBothSidesAfterCrash();
    expect(keptRefs()).not.toEqual([]);
    for (const worker of [sender, receiver]) git(worker.worktreePath, 'reset', '--hard', base);
    expect(cleanupTeamWorktrees(config.teamName, repoRoot).preserved).toEqual([]);
    expect(keptRefs()).toEqual([]);
  });

  it.each(
    (['first', 'second'] as const).flatMap(restored => [false, true].map(restart => [restored, restart] as const)),
  )('waits for both parents of an amended merge when only the %s is restored (restart: %s)', async (restored, restart) => {
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(worker.name, base);
    const second = await fixture.commitFile(worker.name, 'second.txt', 'second\n');
    git(worker.worktreePath, 'reset', '--hard', base);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    git(worker.worktreePath, 'merge', '--no-edit', second);
    const published = fixture.getBranchSha(worker.branch);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    await handle.pollOnce();
    expect(ancestryStatus(published)).toBe(0);
    rmSync(hook, { force: true });

    // The worker amends its merge while the checkout is still to be confirmed, and the amended merge is refused.
    git(worker.worktreePath, 'commit', '--amend', '-m', 'amended merge');
    const amended = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'checkout', leaderBranch);
    const refusal = join(dirname(hook), 'pre-merge-commit');
    writeFileSync(refusal, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(amended)).toBe(1);
    const state = JSON.parse(readFileSync(join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json'), 'utf-8'));
    expect(state.pendingFanOut?.workers?.[worker.name]).toBeUndefined();
    git(repoRoot, 'reset', '--hard', base);
    rmSync(refusal, { force: true });
    if (restart) {
      await drain(handle);
      handle = await start();
      await handle.registerWorker(worker.name, base);
    }
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);

    const [back, other] = restored === 'first' ? [first, second] : [second, first];
    git(repoRoot, 'reset', '--hard', back);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(back);

    git(repoRoot, 'merge', '--no-edit', other);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(amended)).toBe(0);
  }, 30_000);

  it.each(
    (['first', 'every'] as const).flatMap(kept => [false, true].map(restart => [kept, restart] as const)),
  )('does not replay leader work a worker took over with its %s published commit (restart: %s)', async (kept, restart) => {
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(worker.name, base);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    const second = await fixture.commitFile(worker.name, 'second.txt', 'second\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'leader work');
    const leaderSha = fixture.getBranchSha(leaderBranch);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    await handle.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    rmSync(hook, { force: true });

    // Before the checkout is confirmed, the worker takes the leader work over. Its new merge is refused.
    const back = kept === 'first' ? first : second;
    git(worker.worktreePath, 'reset', '--hard', back);
    git(worker.worktreePath, 'merge', '--no-edit', leaderSha);
    await fixture.commitFile(worker.name, 'newer.txt', 'newer\n');
    git(repoRoot, 'checkout', leaderBranch);
    const refusal = join(dirname(hook), 'pre-merge-commit');
    writeFileSync(refusal, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const state = JSON.parse(readFileSync(join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json'), 'utf-8'));
    expect(state.pendingFanOut?.workers?.[worker.name]).toBeUndefined();
    git(repoRoot, 'reset', '--hard', back);
    rmSync(refusal, { force: true });
    if (restart) {
      await drain(handle);
      handle = await start();
      await handle.registerWorker(worker.name, base);
    }
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(back);

    // Without the leader work its commits are published.
    git(worker.worktreePath, 'reset', '--hard', back);
    const fresh = await fixture.commitFile(worker.name, 'fresh.txt', 'fresh\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(fresh)).toBe(0);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);
  }, 30_000);

  it.each(
    (['first', 'every'] as const).flatMap(kept => [false, true].map(restart => [kept, restart] as const)),
  )('does not replay leader work a worker took over when the leader keeps only the %s commit of an unconfirmed publication (restart: %s)', async (kept, restart) => {
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(worker.name, base);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    const second = await fixture.commitFile(worker.name, 'second.txt', 'second\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'leader work');
    const leaderSha = fixture.getBranchSha(leaderBranch);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    await handle.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    rmSync(hook, { force: true });

    // The worker takes the leader work over and the leader drops it, both before the checkout is confirmed.
    const back = kept === 'first' ? first : second;
    git(worker.worktreePath, 'reset', '--hard', back);
    git(worker.worktreePath, 'merge', '--no-edit', leaderSha);
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', back);
    if (restart) {
      await drain(handle);
      handle = await start();
      await handle.registerWorker(worker.name, base);
    }
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(back);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);

    // Without the leader work its commits are published.
    git(worker.worktreePath, 'reset', '--hard', back);
    const fresh = await fixture.commitFile(worker.name, 'fresh.txt', 'fresh\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(fresh)).toBe(0);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);
  }, 30_000);

  it.each(
    (['before', 'after'] as const).flatMap(when => [false, true].map(restart => [when, restart] as const)),
  )('does not replay a delivery whose sender is unregistered %s the leader drops it (restart: %s)', async (when, restart) => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const senderSha = await fixture.commitFile(sender.name, 'withdrawn.txt', 'withdrawn\n');
    await handle.pollOnce();
    expect(ancestryStatus(senderSha)).toBe(0);
    rmSync(hook, { force: true });
    git(receiver.worktreePath, 'rebase', leaderBranch);
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver\n');

    if (when === 'before') await handle.unregisterWorker(sender.name);
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    if (when === 'after') await handle.unregisterWorker(sender.name);
    if (restart) {
      await drain(handle);
      handle = await start();
      await handle.registerWorker(receiver.name, base);
    }
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);

    // Without the delivery its commits are published.
    git(receiver.worktreePath, 'reset', '--hard', base);
    const fresh = await fixture.commitFile(receiver.name, 'fresh.txt', 'fresh\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(fresh)).toBe(0);
    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
  }, 30_000);

  it('does not replay the kept commit of a rewritten publication after a restart', async () => {
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const kept = await fixture.commitFile(worker.name, 'kept.txt', 'kept\n');
    await fixture.commitFile(worker.name, 'dropped.txt', 'dropped\n');
    await handle.pollOnce();
    expect(ancestryStatus(kept)).toBe(0);
    rmSync(hook, { force: true });

    git(worker.worktreePath, 'reset', '--hard', kept);
    await fixture.commitFile(worker.name, 'newer.txt', 'newer\n');
    git(repoRoot, 'checkout', leaderBranch);
    const refusal = join(dirname(hook), 'pre-merge-commit');
    writeFileSync(refusal, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    git(repoRoot, 'reset', '--hard', base);
    rmSync(refusal, { force: true });
    await drain(handle);

    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    for (let poll = 0; poll < 6; poll += 1) await restarted.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
  });
});

describe('auto-merge of a receiver with an older delivery still pending', () => {
  const context = useMergeFixture({ workerCount: 3 });
  const { start, drain, ancestryStatus, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  const park = 'git symbolic-ref -q HEAD && git checkout -B parked';

  /** The service crashes after `sender` published `withdrawn.txt`, before that publication reached the other workers. */
  async function crashAfterPublication() {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver, other] = fixture.workers;
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    for (const worker of fixture.workers) await handle.registerWorker(worker.name, base);
    const hook = installGitHook('post-merge', park);
    const withdrawn = await fixture.commitFile(sender.name, 'withdrawn.txt', 'withdrawn\n');
    await handle.pollOnce();
    expect(ancestryStatus(withdrawn)).toBe(0);
    rmSync(hook, { force: true });
    const crashed = readFileSync(statePath, 'utf-8');
    await drain(handle);
    writeFileSync(statePath, crashed);
    expect(JSON.parse(crashed).pendingFanOut.workers[sender.name].receiverBases).toHaveProperty(receiver.name);
    git(repoRoot, 'checkout', leaderBranch);
    return { sender, receiver, other, base, hook, withdrawn };
  }

  it('does not publish the older delivery again after a hook gave the receiver a newer one', async () => {
    const { repoRoot, leaderBranch } = config;
    const { sender, receiver, other, base, hook } = await crashAfterPublication();
    git(receiver.worktreePath, 'rebase', leaderBranch);
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver\n');
    const handle = await start();
    for (const worker of [other, receiver, sender]) await handle.registerWorker(worker.name, base);
    git(repoRoot, 'reset', '--hard', base);
    writeFileSync(hook, [
      '#!/bin/sh',
      'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE',
      `git -C ${JSON.stringify(receiver.worktreePath)} merge --no-edit ${leaderBranch}`,
      '',
    ].join('\n'), { mode: 0o755 });
    const newer = await fixture.commitFile(other.name, 'newer.txt', 'newer\n');
    await handle.pollOnce();
    rmSync(hook, { force: true });
    expect(ancestryStatus(newer)).toBe(0);
    expect(ancestryStatus(newer, receiver.branch)).toBe(0);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
    expect(ancestryStatus(receiverSha)).toBe(1);
  }, 30_000);

  it('does not publish the older delivery again after the own publication of the receiver was lost too', async () => {
    const { repoRoot, leaderBranch } = config;
    const { receiver, base, hook, withdrawn } = await crashAfterPublication();
    const handle = await start();
    await handle.registerWorker(receiver.name, base);
    writeFileSync(hook, `#!/bin/sh\n${park}\nexit 0\n`, { mode: 0o755 });
    const own = await fixture.commitFile(receiver.name, 'own.txt', 'own\n');
    await handle.pollOnce();
    rmSync(hook, { force: true });
    expect(ancestryStatus(own)).toBe(0);
    git(receiver.worktreePath, 'merge', '--no-edit', leaderBranch);
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    for (let poll = 0; poll < 2; poll += 1) await handle.pollOnce();

    // The receiver drops its own lost work and keeps the delivery.
    git(receiver.worktreePath, 'reset', '--hard', withdrawn);
    const later = await fixture.commitFile(receiver.name, 'later.txt', 'later\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
    expect(ancestryStatus(later)).toBe(1);

    // Without the delivery its work is published.
    git(receiver.worktreePath, 'reset', '--hard', base);
    git(receiver.worktreePath, 'cherry-pick', later);
    const kept = fixture.getBranchSha(receiver.branch);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(kept)).toBe(0);
    expect(existsSync(join(repoRoot, 'withdrawn.txt'))).toBe(false);
  }, 30_000);

  it('keeps a receiver out when it copies a removed leader-side commit without shared ancestry', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);

    // An earlier successful fan-out gives the receiver a base and advances the leader.
    const first = await fixture.commitFile(sender.name, 'first.txt', 'first\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader work\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'leader work');
    const removedLeader = fixture.getBranchSha(leaderBranch);

    // The second delivery lands under a parked leader and the service crashes before its fan-out.
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const second = await fixture.commitFile(sender.name, 'second.txt', 'second\n');
    await handle.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    rmSync(hook, { force: true });
    const crashed = readFileSync(statePath, 'utf-8');
    await drain(handle);
    writeFileSync(statePath, crashed);
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);

    // The receiver drops its original history and keeps a cherry-picked copy of the removed leader commit.
    git(receiver.worktreePath, 'reset', '--hard', base);
    git(receiver.worktreePath, 'cherry-pick', removedLeader);
    const copied = fixture.getBranchSha(receiver.branch);

    // Removing the sender records the delivery it may have reached on the receiver.
    handle = await start();
    await handle.unregisterWorker(sender.name);
    await handle.registerWorker(receiver.name, base);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);

    // Without the copy the receiver's own work is published.
    git(receiver.worktreePath, 'reset', '--hard', base);
    const own = await fixture.commitFile(receiver.name, 'own.txt', 'own\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(own)).toBe(0);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);
  }, 30_000);

  it('keeps a receiver out when the leader reverted a copy of a removed leader-side commit', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);

    const first = await fixture.commitFile(sender.name, 'first.txt', 'first\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader work\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'leader work');
    const removedLeader = fixture.getBranchSha(leaderBranch);

    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const second = await fixture.commitFile(sender.name, 'second.txt', 'second\n');
    await handle.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    rmSync(hook, { force: true });
    const crashed = readFileSync(statePath, 'utf-8');
    await drain(handle);
    writeFileSync(statePath, crashed);
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    writeFileSync(join(repoRoot, 'leader-copy.txt'), 'leader before copy\n');
    git(repoRoot, 'add', 'leader-copy.txt');
    git(repoRoot, 'commit', '-m', 'leader before copy');
    git(repoRoot, 'cherry-pick', removedLeader);
    git(repoRoot, 'revert', '--no-edit', 'HEAD');
    const revertedLeader = fixture.getBranchSha(leaderBranch);

    git(receiver.worktreePath, 'reset', '--hard', base);
    git(receiver.worktreePath, 'cherry-pick', removedLeader);
    const copied = fixture.getBranchSha(receiver.branch);

    handle = await start();
    await handle.unregisterWorker(sender.name);
    await handle.registerWorker(receiver.name, base);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(revertedLeader);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);
  }, 30_000);
});
