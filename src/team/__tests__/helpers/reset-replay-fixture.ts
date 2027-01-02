import { expect } from 'vitest';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, removeKeptCommitRefs, useMergeFixture } from './merge-fixture.js';

type MergeContext = ReturnType<typeof useMergeFixture>;

export interface ResetReplayHelpersEnv {
  readonly fixture: MergeContext['fixture'];
  readonly config: MergeContext['config'];
  readonly start: MergeContext['start'];
  readonly drain: MergeContext['drain'];
  readonly ancestryStatus: MergeContext['ancestryStatus'];
  readonly installGitHook: MergeContext['installGitHook'];
  readonly events: MergeContext['events'];
}

export function createResetReplayHelpers(env: ResetReplayHelpersEnv) {
  async function publishBothAfterBlockedFanOut() {
    const { fixture, config, start, ancestryStatus, installGitHook } = env;
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const hook = installGitHook('pre-rebase', [
      `[ "$(git rev-parse --show-toplevel)" = ${JSON.stringify(realpathSync(receiver.worktreePath))} ] && exit 1`,
    ].join('\n'));
    await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(ancestryStatus(receiverSha)).toBe(0);
    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json'), 'utf-8',
    )) as { pendingFanOut: { workers: Record<string, { candidate: string }> } };
    const original = persisted.pendingFanOut.workers[sender.name].candidate;
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(original);
    git(repoRoot, 'reset', '--hard', original);
    expect(ancestryStatus(receiverSha)).toBe(1);
    rmSync(hook, { force: true });
    return { handle, receiverSha, original };
  }

  async function withdrawReceiverPublication() {
    const { fixture, config, start, ancestryStatus, installGitHook } = env;
    const { leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    // The dirty receiver misses the sender's fan-out, so the pending publication keeps the older base.
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    const base = fixture.getBranchSha(leaderBranch);
    await handle.pollOnce();
    const leader = fixture.getBranchSha(leaderBranch);
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    expect(ancestryStatus(receiverSha)).toBe(1);

    // The receiver publishes, and the leader hook withdraws that publication.
    const hook = installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${leader}`);
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(fixture.getBranchSha(receiver.branch)).toBe(receiverSha);
    expect(ancestryStatus(receiverSha)).toBe(1);
    rmSync(hook, { force: true });
    git(receiver.worktreePath, 'checkout', '--', 'README.md');
    expect(git(receiver.worktreePath, 'status', '--porcelain')).toBe('');
    return { handle, sender, receiver, receiverSha, leader, base };
  }

  /** A service crashes with a delivered but unconfirmed publication, and the user then removes it from the leader. */
  async function removeDeliveryAfterCrash(keepsPart = false) {
    const { fixture, config, start, ancestryStatus, installGitHook, drain } = env;
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const firstSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    const senderSha = keepsPart ? await fixture.commitFile(sender.name, 'sender-2.txt', 'more\n') : firstSha;
    await handle.pollOnce();
    expect(ancestryStatus(senderSha)).toBe(0);
    rmSync(hook, { force: true });
    // A crashed service leaves the publication unconfirmed, without a final drain.
    const crashed = readFileSync(statePath, 'utf-8');
    await drain(handle);
    writeFileSync(statePath, crashed);
    expect(Object.keys(JSON.parse(crashed).pendingFanOut.workers[sender.name].receiverBases)).toEqual([receiver.name]);

    git(receiver.worktreePath, 'rebase', leaderBranch);
    if (keepsPart) git(receiver.worktreePath, 'reset', '--hard', firstSha);
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    const pendingSenders = () => Object.keys(JSON.parse(readFileSync(statePath, 'utf-8')).pendingFanOut?.workers ?? {});
    return { sender, receiver, base, pendingSenders, restarted: await start() };
  }

  /** Deletes a removed commit for good, as Git does once nothing refers to it any more. */
  function pruneCommit(sha: string, base: string): void {
    const { config } = env;
    const { repoRoot } = config;
    git(repoRoot, 'branch', '-D', 'parked');
    git(join(repoRoot, '.omc', 'team', config.teamName, 'merger'), 'checkout', '--detach', '--force', base);
    removeKeptCommitRefs(repoRoot);
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
    git(repoRoot, 'prune', '--expire=now');
    expect(() => git(repoRoot, 'cat-file', '-e', sha)).toThrow();
  }

  function acceptWithdrawnTip(receiverBranch: string): string {
    const { fixture, config } = env;
    git(config.repoRoot, 'merge', '--no-ff', '--no-edit', receiverBranch);
    return fixture.getBranchSha(config.leaderBranch);
  }

  function advanceLeader(file: string, content: string): string {
    const { fixture, config } = env;
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, file), content);
    git(repoRoot, 'add', '--', file);
    git(repoRoot, 'commit', '-m', `leader ${file}`);
    return fixture.getBranchSha(leaderBranch);
  }

  function assertReplacementPublished(after: string, leader2: string, withdrawn: string): void {
    const { fixture, config, ancestryStatus } = env;
    const { repoRoot, leaderBranch } = config;
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(leader2);
    expect(ancestryStatus(leader2)).toBe(0);
    expect(ancestryStatus(after)).toBe(0);
    expect(ancestryStatus(withdrawn)).toBe(1);
    expect(existsSync(join(repoRoot, 'after-replacement.txt'))).toBe(true);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
  }

  async function leaveUnconfirmedReceiverPublication() {
    const { fixture, config, start, installGitHook } = env;
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    const before = fixture.getBranchSha(leaderBranch);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(before);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    rmSync(hook, { force: true });
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', before);
    expect(fixture.getBranchSha(leaderBranch)).toBe(before);
    return { handle, receiver, receiverSha, before };
  }

  async function leaveLeaderResetByHook() {
    const { fixture, config, start, installGitHook, events } = env;
    const { repoRoot, leaderBranch } = config;
    const [first, second] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(first.name, base);
    await handle.registerWorker(second.name, base);
    const hook = installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${base}`);
    const firstSha = await fixture.commitFile(first.name, 'withdrawn.txt', 'work\n');
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events().filter((event) => event.type === 'merge_succeeded')).toHaveLength(0);
    rmSync(hook, { force: true });
    return { repoRoot, leaderBranch, base, handle, first, second, firstSha };
  }

  async function undoPublicationContainingEarlierTip() {
    const { fixture, config, start, ancestryStatus, installGitHook } = env;
    const { repoRoot, leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'leader before the worker');
    const leaderBeforeEarlier = fixture.getBranchSha(leaderBranch);
    const earlier = await fixture.commitFile(worker.name, 'a.txt', 'A\n');
    await handle.pollOnce();
    expect(ancestryStatus(earlier)).toBe(0);
    const leaderAfterEarlier = fixture.getBranchSha(leaderBranch);

    const hook = installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${leaderAfterEarlier}`);
    const later = await fixture.commitFile(worker.name, 'b.txt', 'B\n');
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(leaderAfterEarlier);
    rmSync(hook, { force: true });
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/').split('\n').some((ref) => ref.endsWith(`/${earlier}`))).toBe(true);
    return { handle, worker, base, earlier, later, leaderBeforeEarlier };
  }

  /** A worker's publication is undone by a leader hook, and the worker then rewrites its own work onto a newer leader. */
  async function undoAndRewriteOwnPublication() {
    const { fixture, config, start, installGitHook } = env;
    const { leaderBranch } = config;
    const [worker] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const undone = await fixture.commitFile(worker.name, 'own.txt', 'own work\n');
    const hook = installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${base}`);
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    rmSync(hook, { force: true });
    return { handle, worker, base, undone };
  }

  return {
    publishBothAfterBlockedFanOut,
    withdrawReceiverPublication,
    removeDeliveryAfterCrash,
    pruneCommit,
    acceptWithdrawnTip,
    advanceLeader,
    assertReplacementPublished,
    leaveUnconfirmedReceiverPublication,
    leaveLeaderResetByHook,
    undoPublicationContainingEarlierTip,
    undoAndRewriteOwnPublication,
  };
}
