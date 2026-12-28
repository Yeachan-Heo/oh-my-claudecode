import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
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
      `[ "$(git rev-parse --show-toplevel)" = ${JSON.stringify(receiver.worktreePath)} ] && exit 1`,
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
});
