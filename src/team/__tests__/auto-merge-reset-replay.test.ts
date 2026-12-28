import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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
});
