import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge of a receiver that holds both sides of a removed delivery', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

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

  it('publishes receiver work once the receiver drops both sides', async () => {
    const { sender, receiver, base, receiverSha } = await removeBothSidesAfterCrash();
    const handle = await start();
    await handle.registerWorker(receiver.name, base);
    await handle.registerWorker(sender.name, base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    git(receiver.worktreePath, 'reset', '--hard', base);
    await handle.pollOnce();
    git(receiver.worktreePath, 'cherry-pick', receiverSha);
    const kept = fixture.getBranchSha(receiver.branch);
    for (let poll = 0; poll < 4; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(kept)).toBe(0);
    expect(existsSync(join(config.repoRoot, 'sender.txt'))).toBe(false);
    expect(existsSync(join(config.repoRoot, 'leader.txt'))).toBe(false);
  });
});
