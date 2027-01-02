import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge of a receiver that copied a lost leader-side edit with different context', () => {
  const context = useMergeFixture({ workerCount: 2 });
  const { start, drain, ancestryStatus, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  const sharedFile = 'shared.txt';
  const sharedLines = [
    'line one',
    'line two',
    'line three',
    'line four',
    'line five',
    'line six',
    'line seven',
  ];
  const sharedText = (edits: Record<number, string> = {}): string => `${sharedLines
    .map((line, index) => edits[index + 1] ?? line)
    .join('\n')}\n`;

  /** An earlier fan-out, a removed leader-side edit and a pending second delivery whose sender is unregistered. */
  async function loseLeaderEditAndDelivery() {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');

    writeFileSync(join(repoRoot, sharedFile), sharedText());
    git(repoRoot, 'add', sharedFile);
    git(repoRoot, 'commit', '-m', 'shared file');
    const base = fixture.getBranchSha(leaderBranch);
    for (const worker of fixture.workers) git(worker.worktreePath, 'reset', '--hard', base);

    const handle = await start();
    await handle.registerWorker(sender.name, base);
    await handle.registerWorker(receiver.name, base);

    // An earlier successful fan-out gives the receiver a base and advances the leader.
    const first = await fixture.commitFile(sender.name, 'first.txt', 'first\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);
    writeFileSync(join(repoRoot, sharedFile), sharedText({ 4: 'LEADER EDIT' }));
    git(repoRoot, 'add', sharedFile);
    git(repoRoot, 'commit', '-m', 'leader edit');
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
    return { sender, receiver, base, removedLeader };
  }

  it('keeps a receiver out when it copies the removed leader edit after changing a nearby line', async () => {
    const { repoRoot, leaderBranch } = config;
    const { sender, receiver, base, removedLeader } = await loseLeaderEditAndDelivery();

    // The receiver drops its history, changes a line within context 3 of the edit, then cherry-picks the edit.
    git(receiver.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(receiver.worktreePath, sharedFile), sharedText({ 1: 'RECEIVER NEARBY EDIT' }));
    git(receiver.worktreePath, 'add', sharedFile);
    git(receiver.worktreePath, 'commit', '-m', 'nearby edit');
    git(receiver.worktreePath, 'cherry-pick', removedLeader);
    const copied = fixture.getBranchSha(receiver.branch);
    expect(git(receiver.worktreePath, 'show', '--format=', 'HEAD')).toContain('LEADER EDIT');

    // Removing the sender records the delivery it may have reached on the receiver.
    const handle = await start();
    await handle.unregisterWorker(sender.name);
    await handle.registerWorker(receiver.name, base);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(copied)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(readFileSync(join(repoRoot, sharedFile), 'utf-8')).not.toContain('LEADER EDIT');
  }, 30_000);

  it('merges a receiver that changed a nearby line without taking the lost edit', async () => {
    const { repoRoot } = config;
    const { sender, receiver, base } = await loseLeaderEditAndDelivery();

    git(receiver.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(receiver.worktreePath, sharedFile), sharedText({ 1: 'RECEIVER NEARBY EDIT' }));
    git(receiver.worktreePath, 'commit', '-am', 'nearby edit');
    const own = await fixture.commitFile(receiver.name, 'own.txt', 'own\n');

    const handle = await start();
    await handle.unregisterWorker(sender.name);
    await handle.registerWorker(receiver.name, base);
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(own)).toBe(0);
    expect(existsSync(join(repoRoot, 'own.txt'))).toBe(true);
    expect(readFileSync(join(repoRoot, sharedFile), 'utf-8')).toContain('RECEIVER NEARBY EDIT');
    expect(existsSync(join(repoRoot, 'second.txt'))).toBe(false);
    expect(readFileSync(join(repoRoot, sharedFile), 'utf-8')).not.toContain('LEADER EDIT');
  }, 30_000);
});
