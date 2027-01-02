import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture, withFailingGit } from './helpers/merge-fixture.js';
import { atomicWriteJson } from '../fs-utils.js';

describe('auto-merge pending receiver bases', () => {
  const context = useMergeFixture({ workerCount: 3 });
  const { start, ancestryStatus, events, installGitHook } = context;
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
    git(repoRoot, 'merge', '--no-ff', '-m', 'merge old', oldWorkerSha);
    const oldCandidate = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'merge', '--no-ff', '-m', 'merge new', newWorkerSha);
    const newCandidate = git(repoRoot, 'rev-parse', 'HEAD');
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

  it('retires a delivered receiver from every pending sender, not only the publishing one', async () => {
    const [firstSender, receiver, secondSender] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(firstSender.name);
    await handle.registerWorker(receiver.name);
    await handle.registerWorker(secondSender.name);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    const firstSha = await fixture.commitFile(firstSender.name, 'first.txt', 'first\n');
    await handle.pollOnce();

    expect(ancestryStatus(firstSha)).toBe(0);
    const pending = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { receiverBases?: Record<string, string> }> };
    };
    expect(pending.pendingFanOut?.workers?.[firstSender.name]?.receiverBases?.[receiver.name]).toBeTruthy();

    // Installed after the first publication, so it runs only during the second. Git gives hooks GIT_DIR and
    // GIT_PREFIX of the repository being merged; clear them so -C targets the receiver worktree.
    installGitHook('post-merge', `env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${JSON.stringify(receiver.worktreePath)} checkout -- README.md`);
    const secondSha = await fixture.commitFile(secondSender.name, 'second.txt', 'second\n');
    await handle.pollOnce();

    expect(ancestryStatus(secondSha)).toBe(0);
    expect(ancestryStatus(firstSha, receiver.branch)).toBe(0);
    expect(ancestryStatus(secondSha, receiver.branch)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'rebase_succeeded', worker: receiver.name }));
    const saved = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { receiverBases?: Record<string, string> }> };
    };
    // The first sender's record survives; only the delivered receiver key is retired from it.
    expect(saved.pendingFanOut?.workers?.[firstSender.name]).toBeDefined();
    expect(saved.pendingFanOut?.workers?.[firstSender.name]?.receiverBases?.[receiver.name]).toBeUndefined();
  });
});

describe('auto-merge pending checkout confirmation', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, events, installGitHook } = context;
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
    // A leader ref lock makes publication fail after the checkout check, so only the resume can clear the block.
    const leaderLock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    writeFileSync(leaderLock, '');
    await restarted.pollOnce();
    expect(ancestryStatus(second)).toBe(1);
    const resumed = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { checkoutRequired?: boolean }> };
    };
    expect(resumed.pendingFanOut?.workers?.[sender.name]?.checkoutRequired).toBe(false);
    rmSync(leaderLock);
    await restarted.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
    const cleared = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { checkoutRequired?: boolean }> };
    };
    expect(cleared.pendingFanOut?.workers?.[sender.name]?.checkoutRequired).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each([
    ['at once', false, false],
    ['after an unreadable confirmation', true, false],
    ['after the worker dropped its last commit', false, true],
    ['after an unreadable confirmation of a dropped commit', true, true],
  ])('promotes an older fan-out base to the confirmed publication before retiring it: %s', async (_name, unreadable, rewritten) => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    const base = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(base);

    // The receiver publishes while the leader checkout moves away, so confirmation is still pending.
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const receiverSha = await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const tip = rewritten ? await fixture.commitFile(receiver.name, 'dropped.txt', 'dropped later\n') : receiverSha;
    await handle.pollOnce();
    expect(ancestryStatus(tip)).toBe(0);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    rmSync(hook, { force: true });

    if (rewritten) git(receiver.worktreePath, 'reset', '--keep', receiverSha);
    // Newer receiver work conflicts with the sender publication while confirmation runs.
    const newer = await fixture.commitFile(receiver.name, 'sender.txt', 'newer receiver work\n');
    git(repoRoot, 'checkout', leaderBranch);
    const confirmation = `merge-base ${rewritten ? '--all' : '--is-ancestor'} -- ${tip} ${newer}`;
    if (unreadable) await withFailingGit(repoRoot, confirmation, () => handle.pollOnce());
    else await handle.pollOnce();
    expect(fixture.getBranchSha(receiver.branch)).toBe(newer);
    // Newer work waits for a readable confirmation, so its conflict is reported only without the failed read.
    const conflict = expect.objectContaining({ type: 'merge_conflict', worker: receiver.name });
    if (unreadable) expect(events()).not.toContainEqual(conflict);
    else expect(events()).toContainEqual(conflict);

    // Restoring the leader reset and cleaning the receiver must not replay the retired publication.
    git(repoRoot, 'reset', '--hard', base);
    git(receiver.worktreePath, 'checkout', '--', 'README.md');
    for (let poll = 0; poll < 6; poll += 1) await handle.pollOnce();

    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(ancestryStatus(receiverSha)).toBe(1);
    expect(existsSync(join(repoRoot, 'receiver.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each([
    ['at once', false],
    ['after an unreadable confirmation', true],
  ])('publishes work committed while the confirmation was pending: %s', async (_name, unreadable) => {
    const { repoRoot, leaderBranch } = config;
    const [sender] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(sender.name, fixture.getBranchSha(leaderBranch));
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const published = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    rmSync(hook, { force: true });

    const newer = await fixture.commitFile(sender.name, 'newer.txt', 'newer sender work\n');
    git(repoRoot, 'checkout', leaderBranch);
    if (unreadable) await withFailingGit(repoRoot, `merge-base --is-ancestor -- ${published} ${newer}`, () => handle.pollOnce());
    for (let poll = 0; poll < 5; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(newer)).toBe(0);
    expect(readFileSync(join(repoRoot, 'newer.txt'), 'utf-8')).toBe('newer sender work\n');
  });

  it.skipIf(process.platform === 'win32').each([
    ['in the same service', false, false],
    ['while the service is down', true, false],
    ['while the service is down, and the restart fails its first ancestry read', true, true],
  ])('publishes work that replaced an unconfirmed publication after the leader dropped it: %s', async (_name, restart, unreadable) => {
    const { repoRoot, leaderBranch } = config;
    const [sender] = fixture.workers;
    const base = fixture.getBranchSha(leaderBranch);
    let handle = await start();
    await handle.registerWorker(sender.name, base);
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');
    const dropped = await fixture.commitFile(sender.name, 'dropped.txt', 'dropped work\n');
    await handle.pollOnce();
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    rmSync(hook, { force: true });
    if (restart) {
      const crashed = readFileSync(persistedPath, 'utf-8');
      await context.drain(handle);
      writeFileSync(persistedPath, crashed);
    }

    git(repoRoot, 'checkout', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    git(sender.worktreePath, 'reset', '--hard', base);
    const replacement = await fixture.commitFile(sender.name, 'replacement.txt', 'replacement work\n');
    if (restart) {
      handle = await start();
      const register = () => handle.registerWorker(sender.name, base);
      if (unreadable) await withFailingGit(repoRoot, 'merge-base --is-ancestor', register, true);
      else await register();
    }
    for (let poll = 0; poll < 5; poll += 1) await handle.pollOnce();

    expect(ancestryStatus(replacement)).toBe(0);
    expect(ancestryStatus(dropped)).toBe(1);
  });
});
