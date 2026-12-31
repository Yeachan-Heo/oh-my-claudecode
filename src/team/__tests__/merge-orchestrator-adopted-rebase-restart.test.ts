// Regression: a rebase the worker started itself must not leave its old base for the next owner to trust.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a worker-started rebase that finishes between two owners', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
    }).trim();
  }

  /** Makes one of Git's rebase files unreadable: a directory takes its place until the returned call. */
  function hideRebaseFile(cwd: string, name: string): () => void {
    const found = git(cwd, 'rev-parse', '--git-path', `rebase-merge/${name}`);
    const path = isAbsolute(found) ? found : join(cwd, found);
    renameSync(path, `${path}.hidden`);
    mkdirSync(path);
    return () => {
      rmdirSync(path);
      renameSync(`${path}.hidden`, path);
    };
  }

  /**
   * An owner sees the worker's paused rebase onto `target` and stops, unless it is kept.
   * With `unreadable`, its first look cannot read that file of the rebase.
   */
  async function stopOwnerDuringRebase(
    reflogs: 'on' | 'off', target: 'leader' | 'foreign', keepOwner = false, unreadable?: string,
  ) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `adopted-rebase-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    if (reflogs === 'off') {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      for (const cwd of [repoRoot, worker.worktreePath]) {
        const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
        rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
      }
    }
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    if (target === 'foreign') git(repoRoot, 'checkout', '-q', '-b', 'foreign');
    writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
    writeFileSync(join(repoRoot, 'other.txt'), 'other\n');
    git(repoRoot, 'add', 'shared.txt', 'other.txt');
    git(repoRoot, 'commit', '-q', '-m', 'other work');
    if (target === 'foreign') git(repoRoot, 'checkout', '-q', leaderBranch);
    expect(() => git(worker.worktreePath, 'rebase', target === 'foreign' ? 'foreign' : leaderBranch)).toThrow();
    const restore = unreadable ? hideRebaseFile(worker.worktreePath, unreadable) : undefined;
    await owner.pollOnce();
    restore?.();
    expect(git(worker.worktreePath, 'status')).toContain('rebase in progress');
    if (!keepOwner) {
      await owner.drainAndStop({ handOff: true });
      active = undefined;
    }

    const finish = (): string => {
      writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
      git(worker.worktreePath, 'add', 'shared.txt');
      git(worker.worktreePath, 'rebase', '--continue');
      return fixture.getBranchSha(worker.branch);
    };
    const startSuccessor = async (): Promise<OrchestratorHandle> => {
      const successor = await startMergeOrchestrator(config);
      active = successor;
      await successor.registerWorker(worker.name);
      for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
      return successor;
    };
    const inLeader = (sha: string): boolean => git(repoRoot, 'branch', '--contains', sha, '--format=%(refname:short)')
      .split('\n').includes(leaderBranch);
    return { repoRoot, worker, base, owner, finish, startSuccessor, inLeader };
  }

  it.each(['on', 'off'] as const)('does not bring back removed leader commits with reflogs %s', async (reflogs) => {
    const { repoRoot, base, finish, startSuccessor } = await stopOwnerDuringRebase(reflogs, 'leader');
    finish();
    git(repoRoot, 'reset', '-q', '--hard', base);

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'other.txt'))).toBe(false);
  }, 30_000);

  it.each(['on', 'off'] as const)('does not publish commits that never were in the leader with reflogs %s', async (reflogs) => {
    const { base, finish, startSuccessor } = await stopOwnerDuringRebase(reflogs, 'foreign');
    finish();

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
  }, 30_000);

  it.each([['on', true], ['off', false]] as const)('settles the resolved result with reflogs %s only when the reflog proves its changed commit (merged: %s)', async (reflogs, merges) => {
    const { finish, startSuccessor, inLeader } = await stopOwnerDuringRebase(reflogs, 'leader');
    const resolved = finish();

    await startSuccessor();
    expect(inLeader(resolved)).toBe(merges);
  }, 30_000);

  it.each(['leader', 'foreign'] as const)('merges later work after a rebase onto the %s was aborted', async (target) => {
    const { repoRoot, worker, startSuccessor, inLeader } = await stopOwnerDuringRebase('on', target);
    git(worker.worktreePath, 'rebase', '--abort');
    // The leader drops its conflicting change, so only the base decides.
    if (target === 'leader') {
      git(repoRoot, 'rm', '-q', 'shared.txt');
      git(repoRoot, 'commit', '-q', '-m', 'drop shared');
    }
    const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');

    await startSuccessor();
    expect(inLeader(later)).toBe(true);
  }, 30_000);

  it.each(['abort', 'quit'].flatMap(end => (['leader', 'foreign'] as const).map(target => [end, target] as const)))(
    'merges the unchanged tip and later work after --%s of a rebase onto the %s without reflogs',
    async (end, target) => {
      const { repoRoot, worker, startSuccessor, inLeader } = await stopOwnerDuringRebase('off', target);
      const original = fixture.getBranchSha(worker.branch);
      git(worker.worktreePath, 'rebase', `--${end}`);
      if (end === 'quit') git(worker.worktreePath, 'checkout', '-q', '--force', worker.branch);
      expect(fixture.getBranchSha(worker.branch)).toBe(original);
      if (target === 'leader') {
        git(repoRoot, 'rm', '-q', 'shared.txt');
        git(repoRoot, 'commit', '-q', '-m', 'drop shared');
      }

      const successor = await startSuccessor();
      expect(inLeader(original)).toBe(true);
      const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
      await successor.pollOnce();
      expect(inLeader(later)).toBe(true);
    },
    30_000,
  );

  it.each([
    ['leader', 'the next owner'], ['foreign', 'the next owner'], ['pruned', 'the next owner'],
    ['leader', 'the same owner'], ['foreign', 'the same owner'],
  ] as const)('merges work committed after an abort of a rebase onto the %s without reflogs before %s looks', async (target, next) => {
    const same = next === 'the same owner';
    const { repoRoot, worker, owner, startSuccessor, inLeader } =
      await stopOwnerDuringRebase('off', target === 'leader' ? 'leader' : 'foreign', same);
    git(worker.worktreePath, 'rebase', '--abort');
    if (target === 'leader') {
      git(repoRoot, 'rm', '-q', 'shared.txt');
      git(repoRoot, 'commit', '-q', '-m', 'drop shared');
    }
    if (target === 'pruned') {
      const foreign = git(repoRoot, 'rev-parse', 'foreign');
      git(repoRoot, 'branch', '-q', '-D', 'foreign');
      git(repoRoot, 'prune', '--expire=now');
      expect(() => git(repoRoot, 'cat-file', '-e', foreign)).toThrow();
    }
    const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');

    if (same) await owner.pollOnce();
    else await startSuccessor();
    expect(inLeader(later)).toBe(true);
  }, 30_000);

  it.each(['leader', 'foreign'] as const)(
    'does not publish the %s target after the worker merged its old tip into the rebased branch without reflogs',
    async (target) => {
      const { repoRoot, worker, base, finish, startSuccessor } = await stopOwnerDuringRebase('off', target);
      const original = fixture.getBranchSha(worker.branch);
      finish();
      git(worker.worktreePath, 'merge', '-q', '-s', 'ours', '-m', 'keep the old tip', original);
      if (target === 'leader') git(repoRoot, 'reset', '-q', '--hard', base);

      await startSuccessor();
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    },
    30_000,
  );

  it.each([false, true])(
    'does not restore the base of an aborted rebase without reflogs after the leader dropped the target (later commit: %s)',
    async (commits) => {
      const { repoRoot, worker, base, startSuccessor } = await stopOwnerDuringRebase('off', 'leader');
      git(worker.worktreePath, 'rebase', '--abort');
      git(repoRoot, 'reset', '-q', '--hard', base);
      if (commits) await fixture.commitFile(worker.name, 'later.txt', 'later\n');

      await startSuccessor();
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    },
    30_000,
  );

  const unreadableFiles = (['head-name', 'orig-head', 'onto'] as const)
    .flatMap(name => (['on', 'off'] as const).map(reflogs => [name, reflogs] as const));

  it.each(unreadableFiles)('settles the result after one failed read of %s with reflogs %s', async (name, reflogs) => {
    const { owner, finish, inLeader } = await stopOwnerDuringRebase(reflogs, 'leader', true, name);
    await owner.pollOnce();
    const resolved = finish();

    for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();
    expect(inLeader(resolved)).toBe(reflogs === 'on');
  }, 30_000);

  it.each(unreadableFiles)('lets the next owner settle the result after one failed read of %s with reflogs %s', async (name, reflogs) => {
    const { owner, finish, startSuccessor, inLeader } = await stopOwnerDuringRebase(reflogs, 'leader', true, name);
    await owner.pollOnce();
    await owner.drainAndStop({ handOff: true });
    const resolved = finish();

    await startSuccessor();
    expect(inLeader(resolved)).toBe(reflogs === 'on');
  }, 30_000);

  it.each(['same owner', 'successor'] as const)(
    'keeps adopted rebase evidence across a malformed HEAD reflog (%s)',
    async (next) => {
      const { owner, worker, finish, startSuccessor, inLeader } = await stopOwnerDuringRebase('on', 'leader', true);
      const resolved = finish();
      const reported = git(worker.worktreePath, 'rev-parse', '--git-path', 'logs/HEAD');
      const reflogPath = isAbsolute(reported) ? reported : join(worker.worktreePath, reported);
      const saved = readFileSync(reflogPath, 'utf-8');
      writeFileSync(reflogPath, 'malformed reflog entry\n');
      await owner.pollOnce();
      writeFileSync(reflogPath, saved);

      if (next === 'successor') {
        await owner.drainAndStop({ handOff: true });
        await startSuccessor();
      } else {
        for (let poll = 0; poll < 5; poll += 1) await owner.pollOnce();
      }
      expect(inLeader(resolved)).toBe(true);
    },
    30_000,
  );

  it.each(unreadableFiles)('publishes nothing from another branch after one failed read of %s with reflogs %s', async (name, reflogs) => {
    const { base, owner, finish } = await stopOwnerDuringRebase(reflogs, 'foreign', true, name);
    await owner.pollOnce();
    finish();

    for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
  }, 30_000);

  it.each(unreadableFiles.flatMap(row => (['finish', 'abort'] as const).map(how => [...row, how] as const)))(
    'does not bring back commits the leader removed between a failed read of %s and the next with reflogs %s (%s)',
    async (name, reflogs, how) => {
      const { repoRoot, worker, base, owner, finish } = await stopOwnerDuringRebase(reflogs, 'leader', true, name);
      git(repoRoot, 'reset', '-q', '--hard', base);
      await owner.pollOnce();
      if (how === 'finish') finish();
      else git(worker.worktreePath, 'rebase', '--abort');

      for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();
      expect(existsSync(join(repoRoot, 'other.txt'))).toBe(false);
    },
    30_000,
  );

  it.each([
    ['finishes it and rebases onto a newer leader commit', 'finish', false],
    ['finishes it, commits and rebases onto a newer leader commit', 'commit', false],
    ['finishes it, goes back and rebases onto a newer leader commit', 'back', false],
    ['aborts it and rebases onto a newer leader commit', 'abort', false],
    ['finishes it and commits', 'none', false],
  ])('without reflogs, when the leader dropped its newest commit, handles a worker that saw its rebase adopted and %s', async (_name, how, merges) => {
    const { repoRoot, worker, finish, startSuccessor, inLeader } = await stopOwnerDuringRebase('off', 'leader');
    const target = fixture.getBranchSha(fixture.leaderBranch);
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    writeFileSync(join(repoRoot, 'newer.txt'), 'newer\n');
    git(repoRoot, 'add', 'newer.txt');
    git(repoRoot, 'commit', '-q', '-m', 'newer leader work');
    const wt = worker.worktreePath;
    const original = git(wt, 'rev-parse', worker.branch);
    if (how === 'abort') git(wt, 'rebase', '--abort');
    else finish();
    if (how === 'commit' || how === 'none') await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    if (how === 'back') git(wt, 'reset', '-q', '--hard', original);
    if (how === 'finish' || how === 'commit') git(wt, 'rebase', '-q', fixture.leaderBranch);
    else if (how !== 'none') {
      expect(() => git(wt, 'rebase', fixture.leaderBranch)).toThrow();
      finish();
    }
    const tip = fixture.getBranchSha(worker.branch);
    expect(existsSync(join(wt, 'newer.txt'))).toBe(how !== 'none');
    git(repoRoot, 'reset', '-q', '--hard', target);
    expect(git(repoRoot, 'reflog', 'show', fixture.leaderBranch)).toBe('');

    const successor = await startSuccessor();
    expect(existsSync(join(repoRoot, 'newer.txt'))).toBe(false);
    expect(inLeader(tip)).toBe(merges);
    expect((await successor.drainAndStop()).unmerged).toHaveLength(merges ? 0 : 1);
    active = undefined;
  }, 30_000);

  it('without reflogs, does not restore withdrawn leader work when a newer leader commit reuses the worker commit metadata', async () => {
    const { repoRoot, worker, finish, startSuccessor, inLeader } = await stopOwnerDuringRebase('off', 'leader');
    const target = fixture.getBranchSha(fixture.leaderBranch);
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    const wt = worker.worktreePath;
    const original = git(wt, 'rev-parse', worker.branch);
    writeFileSync(join(repoRoot, 'newer.txt'), 'newer\n');
    git(repoRoot, 'add', 'newer.txt');
    git(repoRoot, 'commit', '-q', '-C', original);
    git(wt, 'rebase', '--abort');
    expect(() => git(wt, 'rebase', fixture.leaderBranch)).toThrow();
    finish();
    const tip = fixture.getBranchSha(worker.branch);
    expect(existsSync(join(wt, 'newer.txt'))).toBe(true);
    expect(git(wt, 'rev-parse', 'ORIG_HEAD')).toBe(original);
    git(repoRoot, 'reset', '-q', '--hard', target);
    expect(git(repoRoot, 'reflog', 'show', fixture.leaderBranch)).toBe('');

    const successor = await startSuccessor();
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    expect(existsSync(join(repoRoot, 'newer.txt'))).toBe(false);
    expect(inLeader(tip)).toBe(false);
    expect((await successor.drainAndStop()).unmerged).toHaveLength(1);
    active = undefined;
  }, 30_000);

  it('without reflogs, does not restore withdrawn leader work when a substitute differs only in indentation', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `indent-substitute-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    const wt = worker.worktreePath;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    for (const cwd of [repoRoot, wt]) {
      const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
    }
    writeFileSync(join(repoRoot, 'script.py'), 'def f():\n    return 0\n');
    git(repoRoot, 'add', 'script.py');
    git(repoRoot, 'commit', '-q', '-m', 'base script');
    const base = fixture.getBranchSha(leaderBranch);
    git(wt, 'reset', '-q', '--hard', base);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name, base);
    writeFileSync(join(wt, 'script.py'), 'def f():\n        return 1\n');
    git(wt, 'add', 'script.py');
    git(wt, 'commit', '-q', '-m', 'worker change');
    const original = fixture.getBranchSha(worker.branch);
    writeFileSync(join(repoRoot, 'script.py'), 'def f():\n\treturn 0\n');
    git(repoRoot, 'add', 'script.py');
    git(repoRoot, 'commit', '-q', '-m', 'leader work');
    expect(() => git(wt, 'rebase', leaderBranch)).toThrow();
    await owner.pollOnce();
    expect(git(wt, 'status')).toContain('rebase in progress');
    await owner.drainAndStop({ handOff: true });
    active = undefined;
    const target = fixture.getBranchSha(leaderBranch);

    // The later leader commit has the same stable patch id as the omitted worker commit, but different indentation.
    writeFileSync(join(repoRoot, 'script.py'), 'def f():\n        return 1\n');
    git(repoRoot, 'add', 'script.py');
    git(repoRoot, 'commit', '-q', '-C', original);
    const substitute = fixture.getBranchSha(leaderBranch);
    git(wt, 'rebase', '--abort');
    git(wt, 'rebase', leaderBranch);
    expect(fixture.getBranchSha(worker.branch)).toBe(substitute);
    expect(git(wt, 'rev-parse', 'ORIG_HEAD')).toBe(original);
    git(repoRoot, 'reset', '-q', '--hard', target);
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    const workerLog = git(wt, 'rev-parse', '--git-path', 'logs/HEAD');
    rmSync(isAbsolute(workerLog) ? workerLog : join(wt, workerLog), { force: true });
    expect(git(repoRoot, 'reflog', 'show', fixture.leaderBranch)).toBe('');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(target);
    expect(git(repoRoot, 'branch', '--contains', substitute, '--format=%(refname:short)')
      .split('\n')).not.toContain(leaderBranch);
    expect((await successor.drainAndStop()).unmerged).toHaveLength(1);
    active = undefined;
  }, 30_000);

  /** An owner sees the worker rebase a temporary branch or a detached HEAD, not its own branch, and stops unless it is kept. */
  async function stopOwnerDuringOtherRebase(reflogs: 'on' | 'off', head: 'branch' | 'detached', keepOwner: boolean) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `other-rebase-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    if (reflogs === 'off') {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      for (const cwd of [repoRoot, worker.worktreePath]) {
        const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
        rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
      }
    }
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    let owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name, base);
    const work = await fixture.commitFile(worker.name, 'work.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
    writeFileSync(join(repoRoot, 'other.txt'), 'other\n');
    git(repoRoot, 'add', 'shared.txt', 'other.txt');
    git(repoRoot, 'commit', '-q', '-m', 'other work');
    git(worker.worktreePath, 'checkout', '-q', ...(head === 'branch' ? ['-b', 'temporary'] : ['--detach']), base);
    writeFileSync(join(worker.worktreePath, 'shared.txt'), 'temporary\n');
    git(worker.worktreePath, 'add', 'shared.txt');
    git(worker.worktreePath, 'commit', '-q', '-m', 'temporary work');
    expect(() => git(worker.worktreePath, 'rebase', leaderBranch)).toThrow();
    await owner.pollOnce();
    expect(git(worker.worktreePath, 'status')).toContain('rebase in progress');
    expect(fixture.getBranchSha(worker.branch)).toBe(work);
    if (!keepOwner) {
      await owner.drainAndStop({ handOff: true });
      active = undefined;
    }

    /** Ends the rebase, returns to the worker branch and gives the commit the rebase left. */
    const end = (how: 'abort' | 'finish'): string => {
      if (how === 'finish') {
        writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
        git(worker.worktreePath, 'add', 'shared.txt');
      }
      git(worker.worktreePath, 'rebase', how === 'finish' ? '--continue' : '--abort');
      const result = git(worker.worktreePath, 'rev-parse', 'HEAD');
      git(worker.worktreePath, 'checkout', '-q', worker.branch);
      return result;
    };
    const poll = async (): Promise<void> => {
      if (!keepOwner && !active) {
        owner = await startMergeOrchestrator(config);
        active = owner;
        await owner.registerWorker(worker.name);
      }
      for (let count = 0; count < 3; count += 1) await owner.pollOnce();
    };
    const inLeader = (sha: string): boolean => git(repoRoot, 'branch', '--contains', sha, '--format=%(refname:short)')
      .split('\n').includes(leaderBranch);
    return { repoRoot, worker, base, work, end, poll, inLeader };
  }

  const otherRebases = (['on', 'off'] as const).flatMap(reflogs => (['branch', 'detached'] as const)
    .flatMap(head => ([false, true] as const).map(keepOwner => [reflogs, head, keepOwner] as const)));

  it.each(otherRebases.flatMap(row => (['abort', 'finish'] as const).flatMap(how => [false, true].map(commits => [...row, how, commits] as const))))(
    'merges the worker after a rebase of something else with reflogs %s (%s, same owner: %s, %s, later commit first: %s)',
    async (reflogs, head, keepOwner, how, commits) => {
      const { worker, work, end, poll, inLeader } = await stopOwnerDuringOtherRebase(reflogs, head, keepOwner);
      end(how);
      const tip = commits ? await fixture.commitFile(worker.name, 'later.txt', 'later\n') : work;

      await poll();
      expect(inLeader(tip)).toBe(true);
    },
    30_000,
  );

  it.each(otherRebases.flatMap(row => (['reset', 'merge'] as const).map(how => [...row, how] as const)))(
    'does not bring back removed leader commits from a rebase of something else with reflogs %s (%s, same owner: %s, %s)',
    async (reflogs, head, keepOwner, how) => {
      const { repoRoot, worker, base, end, poll } = await stopOwnerDuringOtherRebase(reflogs, head, keepOwner);
      const result = end('finish');
      if (how === 'reset') git(worker.worktreePath, 'reset', '-q', '--hard', result);
      else git(worker.worktreePath, 'merge', '-q', '-m', 'take the other work', result);
      git(repoRoot, 'reset', '-q', '--hard', base);

      await poll();
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
      expect(existsSync(join(repoRoot, 'other.txt'))).toBe(false);
    },
    30_000,
  );

  it.each(['on', 'off'].flatMap(reflogs => (['handoff', 'same-owner'] as const).map(next => [reflogs, next] as const)))(
    'does not restore a merge-retired base across an adopted rebase with reflogs %s (%s)',
    async (reflogs, next) => {
      vi.stubEnv('OMC_RUNTIME_V2', '1');
      vi.stubEnv('OMC_STATE_DIR', undefined);
      vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
      vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
      const teamName = `merge-retired-rebase-${randomUUID().slice(0, 12)}`;
      fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
      const repoRoot = realpathSync(fixture.repoRoot);
      const { leaderBranch } = fixture;
      const worker = fixture.workers[0]!;
      appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
      if (reflogs === 'off') {
        git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
        for (const cwd of [repoRoot, worker.worktreePath]) {
          const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
          rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
        }
      }
      const base = fixture.getBranchSha(leaderBranch);
      git(repoRoot, 'checkout', '-q', '-b', 'foreign');
      writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
      writeFileSync(join(repoRoot, 'foreign-only.txt'), 'other\n');
      git(repoRoot, 'add', 'shared.txt', 'foreign-only.txt');
      git(repoRoot, 'commit', '-q', '-m', 'foreign work');
      git(repoRoot, 'checkout', '-q', leaderBranch);
      const workerSha = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
      expect(() => git(worker.worktreePath, 'rebase', 'foreign')).toThrow();
      const instanceId = randomUUID();
      const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
        lastShas: { [worker.name]: workerSha },
        verified: {
          instanceId,
          leaderBranch,
          bases: {},
          retiredBases: {
            [worker.name]: { baseSha: base, originalSha: workerSha, ontoSha: base, kind: 'merge' },
          },
        },
      }));
      const config = {
        teamName, instanceId, repoRoot, leaderBranch, cwd: repoRoot,
        pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
      };
      const owner = await startMergeOrchestrator(config);
      active = owner;
      await owner.registerWorker(worker.name);
      await owner.pollOnce();
      if (next === 'handoff') {
        await owner.drainAndStop({ handOff: true });
        active = undefined;
      }
      writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
      git(worker.worktreePath, 'add', 'shared.txt');
      git(worker.worktreePath, 'rebase', '--continue');
      if (!active) {
        const successor = await startMergeOrchestrator(config);
        active = successor;
        await successor.registerWorker(worker.name);
      }
      for (let poll = 0; poll < 3; poll += 1) await active.pollOnce();
      expect(fixture.getBranchSha(leaderBranch)).toBe(base);
      expect(existsSync(join(repoRoot, 'foreign-only.txt'))).toBe(false);
    },
    30_000,
  );

  /** An owner observes a paused rebase onto the leader and hands off with its saved rebase evidence. */
  async function adoptRebaseThenHandOff(reflogs: 'on' | 'off') {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `saved-rebase-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    if (reflogs === 'off') {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      for (const cwd of [repoRoot, worker.worktreePath]) {
        const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
        rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
      }
    }
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name, base);
    const workerSha = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
    writeFileSync(join(repoRoot, 'other.txt'), 'other\n');
    git(repoRoot, 'add', 'shared.txt', 'other.txt');
    git(repoRoot, 'commit', '-q', '-m', 'other work');
    const target = fixture.getBranchSha(leaderBranch);
    expect(() => git(worker.worktreePath, 'rebase', leaderBranch)).toThrow();
    await owner.pollOnce();
    expect(git(worker.worktreePath, 'status')).toContain('rebase in progress');
    await owner.drainAndStop({ handOff: true });
    active = undefined;
    return { repoRoot, worker, base, target, workerSha, config };
  }

  it('keeps saved rebase evidence when the successor cannot read a rebase file before a leader reset', async () => {
    const { repoRoot, worker, base, target, config } = await adoptRebaseThenHandOff('off');
    const statePath = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
    const successor = await startMergeOrchestrator(config);
    active = successor;
    const restore = hideRebaseFile(worker.worktreePath, 'onto');
    try {
      await successor.registerWorker(worker.name);
    } finally {
      restore();
    }
    const persisted = JSON.parse(readFileSync(statePath, 'utf-8')) as {
      verified?: { retiredBases?: Record<string, Record<string, unknown>> };
    };
    expect(persisted.verified?.retiredBases?.[worker.name]).toMatchObject({
      kind: 'rebase', ontoSha: target, observed: true, target,
    });

    git(repoRoot, 'reset', '-q', '--hard', base);
    await successor.pollOnce();
    git(worker.worktreePath, 'rebase', '--abort');
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
  }, 30_000);

  it('keeps saved rebase evidence when the leader is reset before the successor adopts the rebase', async () => {
    const { repoRoot, worker, base, config } = await adoptRebaseThenHandOff('off');
    git(repoRoot, 'reset', '-q', '--hard', base);
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name);
    git(worker.worktreePath, 'rebase', '--abort');
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
  }, 30_000);

  it.each([true, false])('does not re-publish a removed merge after a merge-kind record was replaced by an adopted rebase (published: %s)', async (published) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `merge-replaced-abort-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
    writeFileSync(join(repoRoot, 'other.txt'), 'other\n');
    git(repoRoot, 'add', 'shared.txt', 'other.txt');
    git(repoRoot, 'commit', '-q', '-m', 'other work');
    const target = fixture.getBranchSha(leaderBranch);
    const workerSha = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    if (published) {
      git(repoRoot, 'merge', '-q', '--no-ff', '-s', 'ours', '-m', 'published worker', worker.branch);
      git(repoRoot, 'reset', '-q', '--hard', target);
    }
    expect(() => git(worker.worktreePath, 'rebase', leaderBranch)).toThrow();
    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: workerSha },
      verified: {
        instanceId,
        leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: { baseSha: base, originalSha: workerSha, ontoSha: target, kind: 'merge' },
        },
      },
    }));
    const config = {
      teamName, instanceId, repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name);
    await owner.pollOnce();
    git(worker.worktreePath, 'rebase', '--abort');
    // Drop the conflicting leader change so the worker would merge cleanly if its base were restored.
    git(repoRoot, 'rm', '-q', 'shared.txt');
    git(repoRoot, 'commit', '-q', '-m', 'drop shared');
    const leaderAfter = fixture.getBranchSha(leaderBranch);
    for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();
    const containsWorker = git(repoRoot, 'branch', '--contains', workerSha, '--format=%(refname:short)')
      .split('\n').includes(leaderBranch);
    if (published) {
      expect(fixture.getBranchSha(leaderBranch)).toBe(leaderAfter);
      expect(containsWorker).toBe(false);
    } else {
      expect(containsWorker).toBe(true);
    }
  }, 30_000);

  it.each(['amended', 'followed by another commit'])('merges later work after an adopted rebase when the retired merge is still in the leader (%s)', async (where) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `merge-kept-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(leaderBranch);
    const original = await fixture.commitFile(worker.name, 'first.txt', 'first\n');
    git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'published worker', worker.branch);
    writeFileSync(join(repoRoot, 'shared.txt'), 'other\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-q', ...(where === 'amended' ? ['--amend', '--no-edit'] : ['-m', 'other work']));
    await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    expect(() => git(worker.worktreePath, 'rebase', leaderBranch)).toThrow();
    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: original },
      verified: { instanceId, leaderBranch, bases: {}, retiredBases: {
        [worker.name]: { baseSha: base, originalSha: original, ontoSha: base, kind: 'merge' } } },
    }));
    const config = { teamName, instanceId, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000, drainTimeoutMs: 5_000 };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(worker.name);
    await owner.pollOnce();
    writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
    git(worker.worktreePath, 'add', 'shared.txt');
    git(worker.worktreePath, 'rebase', '--continue');
    for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();
    expect(git(repoRoot, 'show', `${leaderBranch}:shared.txt`)).toBe('resolved');
  }, 30_000);

  /**
   * An owner merges one worker and its fan-out rebase of the other stops on a conflict,
   * then stops while that rebase is paused. Reflogs are off throughout.
   */
  async function stopOwnerDuringFanOutConflict() {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `fanout-conflict-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const trigger = fixture.workers[0]!;
    const other = fixture.workers[1]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    for (const cwd of [repoRoot, trigger.worktreePath, other.worktreePath]) {
      const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
    }
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(trigger.name, base);
    await owner.registerWorker(other.name, base);
    writeFileSync(join(trigger.worktreePath, 'shared.txt'), 'trigger\n');
    writeFileSync(join(trigger.worktreePath, 'other.txt'), 'other\n');
    git(trigger.worktreePath, 'add', 'shared.txt', 'other.txt');
    git(trigger.worktreePath, 'commit', '-q', '-m', 'trigger work');
    await fixture.commitFile(other.name, 'shared.txt', 'other worker\n');
    await owner.pollOnce();
    expect(git(other.worktreePath, 'status')).toContain('rebase in progress');
    const target = fixture.getBranchSha(leaderBranch);
    await owner.drainAndStop({ handOff: true });
    active = undefined;
    const finish = (): string => {
      writeFileSync(join(other.worktreePath, 'shared.txt'), 'resolved\n');
      git(other.worktreePath, 'add', 'shared.txt');
      git(other.worktreePath, 'rebase', '--continue');
      return fixture.getBranchSha(other.branch);
    };
    const startSuccessor = async (): Promise<OrchestratorHandle> => {
      const successor = await startMergeOrchestrator(config);
      active = successor;
      await successor.registerWorker(other.name);
      await successor.registerWorker(trigger.name);
      for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
      return successor;
    };
    const inLeader = (sha: string): boolean => git(repoRoot, 'branch', '--contains', sha, '--format=%(refname:short)')
      .split('\n').includes(leaderBranch);
    return { repoRoot, other, base, target, finish, startSuccessor, inLeader };
  }

  it('holds a fan-out rebase conflict whose resolution changed the commit after its owner exited without reflogs', async () => {
    const { target, finish, startSuccessor, inLeader } = await stopOwnerDuringFanOutConflict();
    const resolved = finish();

    await startSuccessor();
    expect(inLeader(resolved)).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(target);
  }, 30_000);

  it('merges nothing after a fan-out conflict is aborted without reflogs', async () => {
    const { repoRoot, other, target, startSuccessor, inLeader } = await stopOwnerDuringFanOutConflict();
    const original = fixture.getBranchSha(other.branch);
    git(other.worktreePath, 'rebase', '--abort');

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(target);
    expect(inLeader(original)).toBe(false);
    expect(existsSync(join(repoRoot, 'shared.txt'))).toBe(true);
  }, 30_000);

  it('does not bring back removed leader commits when a fan-out conflict is finished after a leader rewind without reflogs', async () => {
    const { repoRoot, base, finish, startSuccessor } = await stopOwnerDuringFanOutConflict();
    finish();
    git(repoRoot, 'reset', '-q', '--hard', base);

    await startSuccessor();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'other.txt'))).toBe(false);
  }, 30_000);
});
