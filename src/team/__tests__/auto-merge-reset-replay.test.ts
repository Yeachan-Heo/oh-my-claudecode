import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, removeKeptCommitRefs, useMergeFixture, withFailingGit } from './helpers/merge-fixture.js';
import { atomicWriteJson } from '../fs-utils.js';

describe('auto-merge reset after a receiver publication', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, installGitHook, events } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  async function publishBothAfterBlockedFanOut() {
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

  it('does not replay work removed by a leader reset after a newer publication', async () => {
    const { leaderBranch } = config;
    const [, receiver] = fixture.workers;
    const { handle, receiverSha, original } = await publishBothAfterBlockedFanOut();

    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(original);
    expect(fixture.getBranchSha(receiver.branch)).toBe(receiverSha);
    expect(ancestryStatus(receiverSha)).toBe(1);
  });

  it('does not replay removed work after a restart either', async () => {
    const { leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const { handle, receiverSha, original } = await publishBothAfterBlockedFanOut();
    await drain(handle);

    const restarted = await start();
    await restarted.registerWorker(receiver.name);
    await restarted.registerWorker(sender.name);
    for (let poll = 0; poll < 6; poll += 1) await restarted.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(original);
    expect(fixture.getBranchSha(receiver.branch)).toBe(receiverSha);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(events().filter((event) => event.type === 'rebase_succeeded' && event.worker === receiver.name)).toHaveLength(0);
  });

  it.each([
    ['after', false], ['before', false], ['after', true], ['before', true],
  ])('does not replay a hook delivery when the leader is reset %s fan-out (amended merge: %s)', async (when, amended) => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const original = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    // The receiver is polled first, so only the fan-out sees it between the hook and the reset.
    await handle.registerWorker(receiver.name);
    await handle.registerWorker(sender.name);
    const hook = installGitHook('post-merge', [
      'git symbolic-ref -q HEAD || exit 0',
      'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX',
      ...(amended ? ['git -c core.hooksPath=/dev/null commit --amend -m amended'] : []),
      `git -C ${JSON.stringify(receiver.worktreePath)} rebase ${leaderBranch}`,
      ...(when === 'before' ? [`git reset --hard ${original}`] : []),
    ].join('\n'));
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    git(receiver.worktreePath, 'merge-base', '--is-ancestor', senderSha, 'HEAD');
    rmSync(hook, { force: true });

    git(repoRoot, 'reset', '--hard', original);
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(original);
    expect(existsSync(join(repoRoot, 'sender.txt'))).toBe(false);
  });

  it('still publishes receiver work after a post-merge hook delivered the leader', async () => {
    const [sender, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(receiver.name);
    await handle.registerWorker(sender.name);
    installGitHook('post-merge', [
      'git symbolic-ref -q HEAD || exit 0',
      'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX',
      `git -C ${JSON.stringify(receiver.worktreePath)} rebase ${config.leaderBranch}`,
    ].join('\n'));
    await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(receiverSha)).toBe(0);
  });

  async function withdrawReceiverPublication() {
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

  it('does not revive a withdrawn receiver publication from an older pending fan-out', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha, leader } = await withdrawReceiverPublication();

    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(fixture.getBranchSha(receiver.branch)).toBe(receiverSha);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: receiver.name, reason: 'worker-base-unknown' }],
    });
    const leaderInbox = readFileSync(join(repoRoot, '.omc', 'state', 'team', config.teamName, 'leader', 'inbox.md'), 'utf8');
    expect(leaderInbox).toContain(receiver.name);
  });

  /** A service crashes with a delivered but unconfirmed publication, and the user then removes it from the leader. */
  async function removeDeliveryAfterCrash(keepsPart = false) {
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

  it.each([
    ['sender', false, false], ['receiver', false, false], ['sender', true, false], ['receiver', true, false],
    ['sender', false, true], ['receiver', false, true], ['sender', true, true], ['receiver', true, true],
  ])('does not replay an unconfirmed delivery removed before a restart that registers the %s first (startup base: %s, only a part kept: %s)', async (first, withBase, keepsPart) => {
    const { sender, receiver, base, restarted } = await removeDeliveryAfterCrash(keepsPart);
    for (const worker of first === 'sender' ? [sender, receiver] : [receiver, sender]) {
      await restarted.registerWorker(worker.name, withBase ? base : undefined);
    }
    for (let poll = 0; poll < 6; poll += 1) await restarted.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(existsSync(join(config.repoRoot, 'sender.txt'))).toBe(false);
  });

  it.each([
    ['the sender registers', 1, false], ['the sender registers', 1, true],
    ['both workers register and poll', 2, false], ['both workers register and poll', 2, true],
  ])('does not replay a removed delivery when the receiver is unreadable while %s (%i, startup base: %s)', async (_when, registered, withBase) => {
    const { sender, receiver, base, pendingSenders, restarted } = await removeDeliveryAfterCrash();
    const startupBase = withBase ? base : undefined;
    await withFailingGit(config.repoRoot, `rev-parse refs/heads/${receiver.branch}`, async () => {
      await restarted.registerWorker(sender.name, startupBase);
      expect(pendingSenders()).toEqual([sender.name]);
      if (registered === 2) {
        await restarted.registerWorker(receiver.name, startupBase);
        await restarted.pollOnce();
        expect(pendingSenders()).toEqual([sender.name]);
      }
    });
    if (registered === 1) await restarted.registerWorker(receiver.name, startupBase);
    for (let poll = 0; poll < 6; poll += 1) await restarted.pollOnce();

    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(existsSync(join(config.repoRoot, 'sender.txt'))).toBe(false);
    expect(pendingSenders()).toEqual([]);
  });

  it('does not replay a removed delivery when the receiver is polled before the sender registers', async () => {
    const { sender, receiver, base, restarted } = await removeDeliveryAfterCrash();
    await restarted.registerWorker(receiver.name, base);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    await restarted.registerWorker(sender.name, base);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
  });

  it('does not wait for a receiver whose worktree and branch are gone', async () => {
    const { sender, receiver, base, pendingSenders, restarted } = await removeDeliveryAfterCrash();
    git(config.repoRoot, 'worktree', 'remove', '--force', receiver.worktreePath);
    git(config.repoRoot, 'branch', '-D', receiver.branch);
    await restarted.registerWorker(sender.name, base);
    expect(pendingSenders()).toEqual([]);
  });

  /** Deletes a removed commit for good, as Git does once nothing refers to it any more. */
  function pruneCommit(sha: string, base: string): void {
    const { repoRoot } = config;
    git(repoRoot, 'branch', '-D', 'parked');
    git(join(repoRoot, '.omc', 'team', config.teamName, 'merger'), 'checkout', '--detach', '--force', base);
    removeKeptCommitRefs(repoRoot);
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
    git(repoRoot, 'prune', '--expire=now');
    expect(() => git(repoRoot, 'cat-file', '-e', sha)).toThrow();
  }

  it('publishes new work after a restart when the commits of a removed delivery were pruned', async () => {
    const { sender, receiver, base, pendingSenders, restarted } = await removeDeliveryAfterCrash();
    const lost = fixture.getBranchSha(sender.branch);
    for (const worker of [sender, receiver]) git(worker.worktreePath, 'reset', '--hard', base);
    pruneCommit(lost, base);
    const replacement = await fixture.commitFile(sender.name, 'replacement.txt', 'new work\n');
    await restarted.registerWorker(sender.name, base);
    await restarted.registerWorker(receiver.name, base);
    for (let poll = 0; poll < 5; poll += 1) await restarted.pollOnce();

    expect(ancestryStatus(replacement)).toBe(0);
    expect(existsSync(join(config.repoRoot, 'sender.txt'))).toBe(false);
    expect(pendingSenders()).toEqual([]);
  });

  it('does not revive a withdrawn receiver publication after a restart', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, sender, receiver, receiverSha, leader, base } = await withdrawReceiverPublication();
    await drain(handle);

    const restarted = await start();
    await restarted.registerWorker(receiver.name, base);
    await restarted.registerWorker(sender.name);
    for (let poll = 0; poll < 6; poll += 1) await restarted.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(fixture.getBranchSha(receiver.branch)).toBe(receiverSha);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
  });

  it('publishes work after a withdrawn receiver resets onto the leader', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, leader } = await withdrawReceiverPublication();

    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    git(receiver.worktreePath, 'reset', '--hard', leader);
    await handle.pollOnce();
    const after = await fixture.commitFile(receiver.name, 'after.txt', 'work after withdrawal\n');
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(after)).toBe(0);
    expect(existsSync(join(repoRoot, 'after.txt'))).toBe(true);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
  });

  it('publishes work after a withdrawn receiver rebases onto the leader', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, leader } = await withdrawReceiverPublication();

    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    git(receiver.worktreePath, 'rebase', leaderBranch);
    const after = await fixture.commitFile(receiver.name, 'after-rebase.txt', 'work after withdrawal\n');
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(after)).toBe(0);
    expect(existsSync(join(repoRoot, 'after-rebase.txt'))).toBe(true);
  });

  it('ignores a withdrawal fence saved by a different team instance', async () => {
    const { repoRoot } = config;
    const [, receiver] = fixture.workers;
    config.instanceId = 'team-instance-old';
    const { handle, receiverSha, base } = await withdrawReceiverPublication();
    await drain(handle);
    const persistedPath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const persisted = JSON.parse(readFileSync(persistedPath, 'utf-8')) as { withdrawnShas?: unknown };
    expect(persisted.withdrawnShas).toBeDefined();

    config.instanceId = 'team-instance-new';
    const next = await start();
    await next.registerWorker(receiver.name, base);
    await next.registerWorker(fixture.workers[0].name);
    for (let poll = 0; poll < 6; poll += 1) await next.pollOnce();

    expect(ancestryStatus(receiverSha)).toBe(0);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(true);
  });

  it('clears a withdrawal fence when the worker is unregistered', async () => {
    const { repoRoot } = config;
    const { handle, receiver, receiverSha, base } = await withdrawReceiverPublication();
    await handle.unregisterWorker(receiver.name);
    await handle.registerWorker(receiver.name, base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(receiverSha)).toBe(0);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(true);
  });

  it('clears a withdrawal fence when the withdrawn commit has been pruned and the worker reset onto the leader', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha, leader } = await withdrawReceiverPublication();
    git(receiver.worktreePath, 'reset', '--hard', leader);
    const mergerPath = handle.getState().mergerWorktreePath;
    git(mergerPath, 'checkout', '--force', '--detach', leader);
    removeKeptCommitRefs(repoRoot);
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    git(receiver.worktreePath, 'reflog', 'expire', '--expire=now', 'HEAD');
    git(mergerPath, 'reflog', 'expire', '--expire=now', 'HEAD');
    git(repoRoot, 'gc', '--prune=now');
    expect(() => git(repoRoot, 'cat-file', '-e', receiverSha)).toThrow();

    const after = await fixture.commitFile(receiver.name, 'after-gc.txt', 'work after gc\n');
    expect(ancestryStatus(after)).toBe(1);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(after)).toBe(0);
    expect(existsSync(join(repoRoot, 'after-gc.txt'))).toBe(true);
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(leader);
  });

  it('publishes work after a restart when the worker was reset to an older base', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const older = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader work\n');
    git(repoRoot, 'add', '--', 'leader.txt');
    git(repoRoot, 'commit', '-m', 'newer leader base');
    const newer = fixture.getBranchSha(leaderBranch);
    expect(ancestryStatus(older, newer)).toBe(0);

    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work on older base\n');
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    const tree = git(repoRoot, 'merge-tree', '--write-tree', older, senderSha).split('\n')[0];
    const candidate = git(repoRoot, 'commit-tree', tree, '-p', older, '-p', senderSha, '-m', 'merge sender');
    const persistedPath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    atomicWriteJson(persistedPath, {
      lastShas: { [receiver.name]: receiverSha, [sender.name]: senderSha },
      baseShas: { [receiver.name]: newer },
      pendingFanOut: {
        instanceId: config.instanceId,
        leaderBranch,
        workers: {
          [sender.name]: {
            workerSha: senderSha,
            leaderSha: older,
            candidate,
            receiverBases: { [receiver.name]: newer },
            checkoutRequired: false,
          },
        },
      },
    });

    const restarted = await start();
    await restarted.registerWorker(receiver.name, older);
    await restarted.registerWorker(sender.name);
    await restarted.pollOnce();

    expect(ancestryStatus(receiverSha)).toBe(0);
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(newer);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: receiver.name }));
    await drain(restarted);
  });

  function acceptWithdrawnTip(receiverBranch: string): string {
    git(config.repoRoot, 'merge', '--no-ff', '--no-edit', receiverBranch);
    return fixture.getBranchSha(config.leaderBranch);
  }

  it('publishes a new worker commit after the leader accepts the withdrawn tip', async () => {
    const { repoRoot } = config;
    const { handle, receiver, receiverSha } = await withdrawReceiverPublication();
    acceptWithdrawnTip(receiver.branch);
    expect(ancestryStatus(receiverSha)).toBe(0);

    const after = await fixture.commitFile(receiver.name, 'after-accepted.txt', 'work after accepted withdrawal\n');
    await handle.pollOnce();

    expect(ancestryStatus(after)).toBe(0);
    expect(existsSync(join(repoRoot, 'after-accepted.txt'))).toBe(true);
  });

  it('publishes a new worker commit rebased onto the leader after the leader accepts the withdrawn tip', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha } = await withdrawReceiverPublication();
    acceptWithdrawnTip(receiver.branch);
    await fixture.commitFile(receiver.name, 'after-rebase-accepted.txt', 'work after accepted withdrawal\n');
    git(receiver.worktreePath, 'rebase', leaderBranch);
    const after = fixture.getBranchSha(receiver.branch);
    expect(ancestryStatus(receiverSha)).toBe(0);

    await handle.pollOnce();

    expect(ancestryStatus(after)).toBe(0);
    expect(existsSync(join(repoRoot, 'after-rebase-accepted.txt'))).toBe(true);
  });

  it('publishes a new worker commit after a restart when the leader accepts the withdrawn tip', async () => {
    const { repoRoot } = config;
    const { handle, receiver, receiverSha, base } = await withdrawReceiverPublication();
    await drain(handle);
    acceptWithdrawnTip(receiver.branch);
    expect(ancestryStatus(receiverSha)).toBe(0);

    const after = await fixture.commitFile(receiver.name, 'after-restart-accepted.txt', 'work after accepted withdrawal\n');
    const restarted = await start();
    await restarted.registerWorker(receiver.name, base);
    await restarted.registerWorker(fixture.workers[0].name);
    await restarted.pollOnce();

    expect(ancestryStatus(after)).toBe(0);
    expect(existsSync(join(repoRoot, 'after-restart-accepted.txt'))).toBe(true);
  });

  it('does not republish work after the leader accepts the withdrawn tip and then resets it away', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha, leader } = await withdrawReceiverPublication();
    acceptWithdrawnTip(receiver.branch);
    expect(ancestryStatus(receiverSha)).toBe(0);
    const after = await fixture.commitFile(receiver.name, 'after-removed.txt', 'work after accepted withdrawal\n');
    await handle.pollOnce();
    expect(ancestryStatus(after)).toBe(0);

    git(repoRoot, 'reset', '--hard', leader);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(ancestryStatus(after)).toBe(1);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
    expect(existsSync(join(repoRoot, 'after-removed.txt'))).toBe(false);
  });

  function advanceLeader(file: string, content: string): string {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, file), content);
    git(repoRoot, 'add', '--', file);
    git(repoRoot, 'commit', '-m', `leader ${file}`);
    return fixture.getBranchSha(leaderBranch);
  }

  function assertReplacementPublished(after: string, leader2: string, withdrawn: string): void {
    const { repoRoot, leaderBranch } = config;
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(leader2);
    expect(ancestryStatus(leader2)).toBe(0);
    expect(ancestryStatus(after)).toBe(0);
    expect(ancestryStatus(withdrawn)).toBe(1);
    expect(existsSync(join(repoRoot, 'after-replacement.txt'))).toBe(true);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
  }

  it('publishes replacement work after a withdrawn worker resets onto the leader and the leader advances', async () => {
    const { leaderBranch } = config;
    const { handle, receiver, receiverSha, leader } = await withdrawReceiverPublication();
    git(receiver.worktreePath, 'reset', '--hard', leader);
    const leader2 = advanceLeader('leader-2.txt', 'leader advanced\n');
    const after = await fixture.commitFile(receiver.name, 'after-replacement.txt', 'replacement work\n');

    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    assertReplacementPublished(after, leader2, receiverSha);
    expect(ancestryStatus(leader, leaderBranch)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('publishes replacement work after an owner restart when the leader advanced', async () => {
    const { handle, receiver, receiverSha, leader, base } = await withdrawReceiverPublication();
    await drain(handle);
    git(receiver.worktreePath, 'reset', '--hard', leader);
    const leader2 = advanceLeader('leader-2.txt', 'leader advanced\n');
    const after = await fixture.commitFile(receiver.name, 'after-replacement.txt', 'replacement work\n');

    const restarted = await start();
    await restarted.registerWorker(receiver.name, base);
    await restarted.registerWorker(fixture.workers[0].name);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();

    assertReplacementPublished(after, leader2, receiverSha);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  });

  it.skipIf(process.platform === 'win32').each([
    'no command', 'merge-base --is-ancestor', 'rev-parse refs/heads/',
  ])('publishes newer sender work after a restart with a pending publication when registration cannot run: %s', async (failing) => {
    const [sender, receiver] = fixture.workers;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const hook = installGitHook('pre-rebase', [
      `[ "$(git rev-parse --show-toplevel)" = ${JSON.stringify(realpathSync(receiver.worktreePath))} ] && exit 1`,
    ].join('\n'));
    const published = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(ancestryStatus(published)).toBe(0);
    await drain(handle);
    const newer = await fixture.commitFile(sender.name, 'newer.txt', 'newer sender work\n');

    const restarted = await start();
    const register = () => restarted.registerWorker(sender.name, base);
    await (failing === 'no command' ? register() : withFailingGit(config.repoRoot, failing, register));
    await restarted.registerWorker(receiver.name);
    rmSync(hook, { force: true });
    for (let poll = 0; poll < 5; poll += 1) await restarted.pollOnce();

    expect(ancestryStatus(newer)).toBe(0);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  });

  it.skipIf(process.platform === 'win32')('retries replacement work after a transient withdrawal read failure during registration', async () => {
    const { handle, receiver, receiverSha, leader, base } = await withdrawReceiverPublication();
    await drain(handle);
    git(receiver.worktreePath, 'reset', '--hard', leader);
    const leader2 = advanceLeader('leader-2.txt', 'leader advanced\n');
    const after = await fixture.commitFile(receiver.name, 'after-replacement.txt', 'replacement work\n');

    const restarted = await start();
    await withFailingGit(config.repoRoot, `merge-base -- ${after} ${leader2}`, async () => {
      await restarted.registerWorker(receiver.name, base);
      await restarted.registerWorker(fixture.workers[0].name);
    });
    for (let poll = 0; poll < 5; poll += 1) await restarted.pollOnce();

    assertReplacementPublished(after, leader2, receiverSha);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  });

  it('publishes replacement work after a withdrawn worker rebases onto the leader and the leader advances', async () => {
    const { leaderBranch } = config;
    const { handle, receiver, receiverSha, leader } = await withdrawReceiverPublication();
    git(receiver.worktreePath, 'rebase', leaderBranch);
    const leader2 = advanceLeader('leader-2.txt', 'leader advanced\n');
    const after = await fixture.commitFile(receiver.name, 'after-replacement.txt', 'replacement work\n');

    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).not.toBe(leader2);
    expect(ancestryStatus(leader2)).toBe(0);
    expect(ancestryStatus(after)).toBe(0);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(ancestryStatus(leader, leaderBranch)).toBe(0);
    expect(existsSync(join(config.repoRoot, 'after-replacement.txt'))).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('publishes replacement work after an owner restart when the worker rebased onto the leader', async () => {
    const { leaderBranch } = config;
    const { handle, receiver, receiverSha, base } = await withdrawReceiverPublication();
    await drain(handle);
    git(receiver.worktreePath, 'rebase', leaderBranch);
    const leader2 = advanceLeader('leader-2.txt', 'leader advanced\n');
    const after = await fixture.commitFile(receiver.name, 'after-replacement.txt', 'replacement work\n');

    const restarted = await start();
    await restarted.registerWorker(receiver.name, base);
    await restarted.registerWorker(fixture.workers[0].name);
    for (let poll = 0; poll < 3; poll += 1) await restarted.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).not.toBe(leader2);
    expect(ancestryStatus(leader2)).toBe(0);
    expect(ancestryStatus(after)).toBe(0);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(config.repoRoot, 'after-replacement.txt'))).toBe(true);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  });

  it('recovers after the leader rewinds below the withdrawal base and the worker resets onto it', async () => {
    const { repoRoot, leaderBranch } = config;
    const { handle, receiver, receiverSha, leader } = await withdrawReceiverPublication();
    git(repoRoot, 'reset', '--hard', `${leader}^`);
    const rewound = fixture.getBranchSha(leaderBranch);
    git(receiver.worktreePath, 'reset', '--hard', rewound);
    const after = await fixture.commitFile(receiver.name, 'after-replacement.txt', 'replacement work\n');

    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    assertReplacementPublished(after, rewound, receiverSha);
    expect(ancestryStatus(leader)).toBe(1);
  });

  it('keeps the fence when the withdrawn tip stays in the worker history merged with the leader', async () => {
    const { leaderBranch } = config;
    const { handle, receiver, receiverSha, leader } = await withdrawReceiverPublication();
    git(receiver.worktreePath, 'merge', '--no-edit', leaderBranch);
    const held = fixture.getBranchSha(receiver.branch);
    expect(ancestryStatus(receiverSha, held)).toBe(0);

    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(ancestryStatus(held)).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: receiver.name, reason: 'worker-base-unknown' }],
    });
  });

  it('keeps the fence when only part of the withdrawn commits stays in the worker history', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    const leader = fixture.getBranchSha(leaderBranch);
    const kept = await fixture.commitFile(receiver.name, 'first.txt', 'first withdrawn commit\n');
    const withdrawn = await fixture.commitFile(receiver.name, 'second.txt', 'second withdrawn commit\n');
    const hook = installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${leader}`);
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    rmSync(hook, { force: true });
    git(receiver.worktreePath, 'checkout', '--', 'README.md');

    git(receiver.worktreePath, 'reset', '--hard', kept);
    git(receiver.worktreePath, 'merge', '--no-edit', leader);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(leader);
    expect(ancestryStatus(kept)).toBe(1);
    expect(ancestryStatus(withdrawn)).toBe(1);
    expect(existsSync(join(repoRoot, 'first.txt'))).toBe(false);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: receiver.name, reason: 'worker-base-unknown' }],
    });
  });

  async function leaveUnconfirmedReceiverPublication() {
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

  async function leaveLeaderResetByHook() {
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

  async function undoPublicationContainingEarlierTip() {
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

  /** A worker's publication is undone by a leader hook, and the worker then rewrites its own work onto a newer leader. */
  async function undoAndRewriteOwnPublication() {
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
