import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { atomicWriteJson } from '../fs-utils.js';

describe('auto-merge pending receiver bases', () => {
  const context = useMergeFixture({ workerCount: 3 });
  const { start, ancestryStatus } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;
  let persistedPath: string;

  beforeEach(() => {
    ({ fixture, config } = context);
    persistedPath = join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
  });

  function commitTree(repoRoot: string, tree: string, parents: string[], message: string): string {
    return execFileSync('git', [
      'commit-tree', tree,
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m', message,
    ], { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  it('publishes a newer pending receiver base after an older one is dropped', async () => {
    const { repoRoot, leaderBranch } = config;
    const [oldSender, receiver, newSender] = fixture.workers;
    config.instanceId = 'pending-bases';
    const base = fixture.getBranchSha(leaderBranch);
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const oldWorkerSha = await fixture.commitFile(oldSender.name, 'old.txt', 'old work\n');
    const newWorkerSha = await fixture.commitFile(newSender.name, 'new.txt', 'new work\n');
    const oldTree = git(repoRoot, 'merge-tree', '--write-tree', base, oldWorkerSha).split('\n')[0];
    const oldCandidate = commitTree(repoRoot, oldTree, [base, oldWorkerSha], 'merge old');
    const newTree = git(repoRoot, 'merge-tree', '--write-tree', oldCandidate, newWorkerSha).split('\n')[0];
    const newCandidate = commitTree(repoRoot, newTree, [oldCandidate, newWorkerSha], 'merge new');
    git(repoRoot, 'update-ref', `refs/heads/${leaderBranch}`, newCandidate, base);
    git(repoRoot, 'reset', '--hard', newCandidate);
    const invalidBase = commitTree(repoRoot, `${base}^{tree}`, [], 'orphan base');

    atomicWriteJson(persistedPath, {
      lastShas: { [oldSender.name]: oldWorkerSha, [receiver.name]: receiverSha, [newSender.name]: newWorkerSha },
      pendingFanOut: {
        instanceId: config.instanceId,
        leaderBranch,
        workers: {
          [oldSender.name]: {
            workerSha: oldWorkerSha,
            leaderSha: base,
            candidate: oldCandidate,
            receiverBases: { [receiver.name]: invalidBase },
            checkoutRequired: false,
          },
          [newSender.name]: {
            workerSha: newWorkerSha,
            leaderSha: oldCandidate,
            candidate: newCandidate,
            receiverBases: { [receiver.name]: base },
            checkoutRequired: false,
          },
        },
      },
    });

    const restarted = await start();
    await restarted.registerWorker(oldSender.name);
    await restarted.registerWorker(receiver.name);
    await restarted.registerWorker(newSender.name);
    await restarted.pollOnce();

    expect(ancestryStatus(oldWorkerSha, receiver.branch)).toBe(0);
    expect(ancestryStatus(newWorkerSha, receiver.branch)).toBe(0);
    expect(ancestryStatus(newWorkerSha)).toBe(0);
  });
});

describe('auto-merge pending checkout confirmation', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;
  let persistedPath: string;

  beforeEach(() => {
    ({ fixture, config } = context);
    persistedPath = join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
  });

  it('publishes newer sender work after the leader checkout moves away with a dirty receiver pending', async () => {
    const { repoRoot } = config;
    const [sender, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    const first = await fixture.commitFile(sender.name, 'first.txt', 'first\n');
    await handle.pollOnce();

    expect(ancestryStatus(first)).toBe(0);
    const saved = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { checkoutRequired?: boolean; receiverBases?: Record<string, string> }> };
    };
    expect(saved.pendingFanOut?.workers?.[sender.name]?.checkoutRequired).toBe(false);
    expect(saved.pendingFanOut?.workers?.[sender.name]?.receiverBases?.[receiver.name]).toBeTruthy();

    git(repoRoot, 'checkout', '-b', 'away');
    const second = await fixture.commitFile(sender.name, 'second.txt', 'second\n');
    await handle.pollOnce();

    expect(ancestryStatus(second)).toBe(0);
  });

  it('keeps the checkout block after a crash before confirmation and clears it once the check passes', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    config.instanceId = 'pending-confirm';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'launch';
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    const first = await fixture.commitFile(sender.name, 'first.txt', 'first\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);

    const saved = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut: { workers: Record<string, { checkoutRequired?: boolean }> };
    };
    expect(saved.pendingFanOut.workers[sender.name].checkoutRequired).toBe(false);
    saved.pendingFanOut.workers[sender.name].checkoutRequired = true;
    atomicWriteJson(persistedPath, saved);
    await drain(handle);

    git(repoRoot, 'checkout', '-b', 'away');
    config.serviceGeneration = 2;
    config.serviceAttemptId = 'recovery';
    const restarted = await start();
    await restarted.registerWorker(sender.name);
    await restarted.registerWorker(receiver.name);
    const second = await fixture.commitFile(sender.name, 'second.txt', 'second\n');

    await restarted.pollOnce();
    expect(ancestryStatus(second)).toBe(1);
    const blocked = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { checkoutRequired?: boolean }> };
    };
    expect(blocked.pendingFanOut?.workers?.[sender.name]?.checkoutRequired).toBe(true);

    git(repoRoot, 'checkout', leaderBranch);
    await restarted.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    const cleared = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { checkoutRequired?: boolean }> };
    };
    expect(cleared.pendingFanOut?.workers?.[sender.name]?.checkoutRequired).toBe(false);
  });
});
