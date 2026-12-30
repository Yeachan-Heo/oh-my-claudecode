import { beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from '../fs-utils.js';
import type { WorkerFixture } from './helpers/git-fixture.js';
import { git, useMergeFixture, withFailingGit } from './helpers/merge-fixture.js';

describe('auto-merge unregister pending publication', () => {
  const context = useMergeFixture({ workerCount: 2 });
  const { start, drain, ancestryStatus, events, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;
  let persistedPath: string;

  beforeEach(() => {
    ({ fixture, config } = context);
    persistedPath = join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
  });

  async function publishWithCheckoutSwitchedAway(): Promise<{ sender: WorkerFixture; copier: WorkerFixture; base: string; published: string; handle: Awaited<ReturnType<typeof start>> }> {
    const { repoRoot, leaderBranch } = config;
    const [sender, copier] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(sender.name, base);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const published = await fixture.commitFile(sender.name, 'sender.txt', 'shared work\n');
    await handle.pollOnce();
    expect(ancestryStatus(published)).toBe(0);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    rmSync(hook, { force: true });
    return { sender, copier, base, published, handle };
  }

  async function resetLeaderAndRegisterCopy(
    copier: WorkerFixture,
    base: string,
    published: string,
    handle: Awaited<ReturnType<typeof start>>,
  ): Promise<string> {
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    git(copier.worktreePath, 'cherry-pick', published);
    const copierSha = git(copier.worktreePath, 'rev-parse', 'HEAD');
    await handle.registerWorker(copier.name, base);
    await handle.pollOnce();
    return copierSha;
  }

  it('records a landed pending publication before unregistering its sender', async () => {
    const { sender, copier, base, published, handle } = await publishWithCheckoutSwitchedAway();

    await handle.unregisterWorker(sender.name);

    const refs = git(config.repoRoot, 'for-each-ref', '--format=%(objectname)', 'refs/omc/team-merge/').split('\n');
    expect(refs).toContain(published);
    const copierSha = await resetLeaderAndRegisterCopy(copier, base, published, handle);

    expect(ancestryStatus(copierSha)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: copier.name }));
    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: copier.name, reason: 'worker-base-unknown' }] });
  });

  it('keeps a landed pending publication recorded across a restart', async () => {
    const { repoRoot } = config;
    const { sender, copier, base, published, handle } = await publishWithCheckoutSwitchedAway();

    await handle.unregisterWorker(sender.name);
    git(repoRoot, 'checkout', config.leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    // The settled merged-tip ref must suffice even when reflog no longer proves the merge.
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    await drain(handle);

    const restarted = await start();
    git(copier.worktreePath, 'cherry-pick', published);
    const copierSha = git(copier.worktreePath, 'rev-parse', 'HEAD');
    await restarted.registerWorker(copier.name, base);
    await restarted.pollOnce();

    expect(ancestryStatus(copierSha)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: copier.name }));
  });

  it.each([[false], [true]])('holds the removed work when Git cannot read the leader while its sender is unregistered (restart: %s)', async (restart) => {
    const { repoRoot, leaderBranch } = config;
    const { sender, copier, base, published, handle: first } = await publishWithCheckoutSwitchedAway();
    let handle = first;

    await withFailingGit(repoRoot, `rev-parse refs/heads/${leaderBranch}`, () => handle.unregisterWorker(sender.name), true);
    if (restart) {
      git(repoRoot, 'checkout', leaderBranch);
      git(repoRoot, 'reset', '--hard', base);
      await drain(handle);
      handle = await start();
    }
    const copierSha = await resetLeaderAndRegisterCopy(copier, base, published, handle);
    await handle.pollOnce();

    expect(ancestryStatus(copierSha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: copier.name, reason: 'worker-base-unknown' }] });
  });

  it('merges unrelated work after Git could not read the leader while a sender was unregistered', async () => {
    const { repoRoot, leaderBranch } = config;
    const { sender, copier, base, handle } = await publishWithCheckoutSwitchedAway();

    await withFailingGit(repoRoot, `rev-parse refs/heads/${leaderBranch}`, () => handle.unregisterWorker(sender.name), true);
    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    const sha = await fixture.commitFile(copier.name, 'own.txt', 'own work\n');
    await handle.registerWorker(copier.name, base);
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it.each([[false], [true]])('does not record a pending publication that never reached the leader (Git fails once: %s)', async (fails) => {
    const [sender, copier] = fixture.workers;
    const base = fixture.getBranchSha(config.leaderBranch);
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'copy me\n');
    atomicWriteJson(persistedPath, {
      lastShas: { [sender.name]: senderSha },
      pendingFanOut: {
        leaderBranch: config.leaderBranch,
        workers: {
          [sender.name]: {
            workerSha: senderSha,
            leaderSha: base,
            candidate: senderSha,
            checkoutRequired: false,
          },
        },
      },
    });
    const handle = await start();

    if (fails) await withFailingGit(config.repoRoot, `rev-parse refs/heads/${config.leaderBranch}`, () => handle.unregisterWorker(sender.name), true);
    else await handle.unregisterWorker(sender.name);
    git(copier.worktreePath, 'cherry-pick', senderSha);
    const copierSha = git(copier.worktreePath, 'rev-parse', 'HEAD');
    await handle.registerWorker(copier.name, base);
    await handle.pollOnce();

    expect(ancestryStatus(copierSha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: copier.name }));
  });

  it('holds a copied patch when the publication was confirmed before unregistering', async () => {
    const [sender, copier] = fixture.workers;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(sender.name, base);
    const published = await fixture.commitFile(sender.name, 'sender.txt', 'shared work\n');
    await handle.pollOnce();
    expect(ancestryStatus(published)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: sender.name }));

    await handle.unregisterWorker(sender.name);
    const copierSha = await resetLeaderAndRegisterCopy(copier, base, published, handle);

    expect(ancestryStatus(copierSha)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: copier.name }));
  });
});
