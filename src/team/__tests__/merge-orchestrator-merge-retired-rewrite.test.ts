import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('retired merge base rewritten by the worker', () => {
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
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function isAncestor(ancestor: string, descendant: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
        cwd: fixture.repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  function disableReflogs(repoRoot: string): void {
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    for (const cwd of [repoRoot, ...fixture.workers.map((worker) => worker.worktreePath)]) {
      const gitDir = git(cwd, 'rev-parse', '--absolute-git-dir');
      rmSync(join(gitDir, 'logs'), { recursive: true, force: true });
    }
  }

  function expireUnreachableLeaderReflog(repoRoot: string, leaderBranch: string): void {
    git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${leaderBranch}`);
  }

  function writeRetiredState(input: {
    repoRoot: string;
    teamName: string;
    instanceId: string;
    leaderBranch: string;
    workerName: string;
    evidence: { baseSha: string; originalSha: string; ontoSha: string; kind: 'merge' };
  }): void {
    const stateDir = join(input.repoRoot, '.omc', 'state', 'team', input.teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [input.workerName]: input.evidence.originalSha },
      verified: {
        instanceId: input.instanceId,
        leaderBranch: input.leaderBranch,
        bases: {},
        retiredBases: { [input.workerName]: input.evidence },
      },
    }));
  }

  function persistedState(repoRoot: string, teamName: string): {
    verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> };
  } {
    return JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'),
      'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
  }

  async function startHandle(repoRoot: string, teamName: string, instanceId: string): Promise<OrchestratorHandle> {
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    return handle;
  }

  function stubRuntimeEnv(): void {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
  }

  async function startRestartFixture(teamName: string) {
    stubRuntimeEnv();
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = fixture.repoRoot;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    return { repoRoot, worker: fixture.workers[0]! };
  }

  function removedLeaderCommit(repoRoot: string): string {
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'removed leader commit');
    return fixture.getBranchSha(fixture.leaderBranch);
  }

  it.each([false, true])(
    'does not merge a removed leader commit back after a rebase between owners (no reflogs: %s)',
    async (noReflogs) => {
      const teamName = `merge-retired-rebase-${randomUUID().slice(0, 12)}`;
      const { repoRoot, worker } = await startRestartFixture(teamName);
      if (noReflogs) disableReflogs(repoRoot);
      const base = fixture.getBranchSha(fixture.leaderBranch);
      const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
      writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
      git(repoRoot, 'add', 'leader.txt');
      git(repoRoot, 'commit', '-qm', 'leader advance');
      const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
      const removedSha = removedLeaderCommit(repoRoot);
      git(worker.worktreePath, 'rebase', fixture.leaderBranch);
      const rebasedWorkerSha = fixture.getBranchSha(worker.branch);
      git(repoRoot, 'reset', '--hard', ontoSha);
      const instanceId = randomUUID();
      writeRetiredState({
        repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
        evidence: { baseSha: base, originalSha, ontoSha, kind: 'merge' },
      });
      const handle = await startHandle(repoRoot, teamName, instanceId);
      await handle.registerWorker(worker.name);
      await handle.pollOnce();
      const drained = await handle.drainAndStop();
      active = undefined;
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(ontoSha);
      expect(isAncestor(removedSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
      expect(isAncestor(rebasedWorkerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
      expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
      expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    },
    30_000,
  );

  it('keeps the retired evidence and holds a rebased worker after the leader reflog lost the removed commit', async () => {
    const teamName = `merge-retired-rebase-expired-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    removedLeaderCommit(repoRoot);
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);
    git(repoRoot, 'reset', '--hard', ontoSha);
    expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    const instanceId = randomUUID();
    const evidence = { baseSha: base, originalSha, ontoSha, kind: 'merge' as const };
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name, evidence,
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(ontoSha);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.[worker.name]).toEqual(evidence);
  }, 30_000);

  it('merges a rebase onto a leader tip still in the leader after a retired merge', async () => {
    const teamName = `merge-retired-rebase-kept-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    removedLeaderCommit(repoRoot);
    const keptLeaderSha = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);
    const rebasedWorkerSha = fixture.getBranchSha(worker.branch);
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha, kind: 'merge' },
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(rebasedWorkerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
    expect(isAncestor(ontoSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
    expect(isAncestor(keptLeaderSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
  }, 30_000);

  it('merges plain new commits on top of originalSha after a retired merge', async () => {
    const teamName = `merge-retired-plain-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    const newerWorkerSha = await fixture.commitFile(worker.name, 'more.txt', 'more\n');
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha, kind: 'merge' },
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(newerWorkerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
  }, 30_000);

  it('holds a reset worker that contains a removed leader commit when the leader reflog lost it', async () => {
    const teamName = `merge-retired-reset-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    const removedSha = removedLeaderCommit(repoRoot);
    git(worker.worktreePath, 'reset', '--hard', removedSha);
    git(repoRoot, 'reset', '--hard', ontoSha);
    expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    const instanceId = randomUUID();
    const evidence = { baseSha: base, originalSha, ontoSha, kind: 'merge' as const };
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name, evidence,
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(ontoSha);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.[worker.name]).toEqual(evidence);
  }, 30_000);

  it.each([
    ['reset to a removed leader commit', ['reset'], 'older', false],
    ['reset to a removed leader commit and then committed', ['reset', 'commit'], 'older', false],
    ['reset to a removed leader commit, with the whole reflog', ['reset', 'commit'], 'none', false],
    ['committed, reset to a removed leader commit and committed, without the reset entry', ['commit', 'reset', 'commit'], 'reset', false],
    ['committed and reset to a removed leader commit, without the reset entry', ['commit', 'reset'], 'reset', false],
    ['only committed', ['commit', 'commit'], 'older', true],
  ])('with expired worker reflog entries, handles a worker that %s', async (_name, steps, expired, expected) => {
    const teamName = `merge-retired-expiry-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    // The leader takes the saved tip itself, so a newer leader commit still contains it.
    git(repoRoot, 'merge', '-q', '--no-edit', worker.branch);
    const kept = fixture.getBranchSha(fixture.leaderBranch);
    const removedSha = removedLeaderCommit(repoRoot);
    for (const [index, step] of steps.entries()) {
      if (step === 'reset') git(worker.worktreePath, 'reset', '--hard', removedSha);
      else await fixture.commitFile(worker.name, `more-${index}.txt`, `more ${index}\n`);
    }
    git(repoRoot, 'reset', '--hard', kept);
    expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    // What `git reflog expire` leaves when these entries are too old.
    const log = join(git(worker.worktreePath, 'rev-parse', '--absolute-git-dir'), 'logs', 'HEAD');
    const lines = readFileSync(log, 'utf-8').split('\n').filter(Boolean);
    const older = lines.findIndex((line) => line.split(' ')[1] === originalSha);
    const left = lines.filter((line, index) => (expired === 'older' ? index > older : expired === 'none' || !line.includes('\treset: ')));
    expect(left.length < lines.length).toBe(expired !== 'none');
    writeFileSync(log, `${left.join('\n')}\n`);
    const workerSha = fixture.getBranchSha(worker.branch);
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha, kind: 'merge' },
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(isAncestor(workerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(expected);
    expect(drained.unmerged).toEqual(expected ? [] : [{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('holds a worker that amended a removed leader commit', async () => {
    const teamName = `merge-retired-amend-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    const removedSha = removedLeaderCommit(repoRoot);
    git(worker.worktreePath, 'reset', '--hard', removedSha);
    writeFileSync(join(worker.worktreePath, 'removed.txt'), 'amended removed\n');
    git(worker.worktreePath, 'add', 'removed.txt');
    git(worker.worktreePath, 'commit', '--amend', '-qm', 'amended leader commit');
    const amendedSha = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'reset', '--hard', ontoSha);
    const instanceId = randomUUID();
    const evidence = { baseSha: base, originalSha, ontoSha, kind: 'merge' as const };
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name, evidence,
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestor(amendedSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(ontoSha);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.[worker.name]).toEqual(evidence);
  }, 30_000);

  it('holds a fast-forwarded worker after a removed publication when the leader reflog lost the merge', async () => {
    const teamName = `merge-retired-ff-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    // The leader merges the worker (publication), the worker fast-forwards to that merge, then the leader rewinds.
    git(repoRoot, 'merge', '--no-ff', '-qm', 'publish worker', worker.branch);
    const publishedSha = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'merge', '--ff-only', publishedSha);
    const forwardedSha = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'reset', '--hard', base);
    expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    const instanceId = randomUUID();
    const evidence = { baseSha: base, originalSha, ontoSha: base, kind: 'merge' as const };
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name, evidence,
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestor(forwardedSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
    expect(isAncestor(originalSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.[worker.name]).toEqual(evidence);
  }, 30_000);

  /** Retired evidence, a leader that moved on, and what the worker did between the owners. */
  async function runAfterHandoff(name: string, between: (paths: { repoRoot: string; worktreePath: string }) => void) {
    const teamName = `merge-retired-${name}-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    between({ repoRoot, worktreePath: worker.worktreePath });
    const newerSha = await fixture.commitFile(worker.name, 'newer.txt', 'newer\n');
    expect(isAncestor(originalSha, newerSha)).toBe(true);
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha, kind: 'merge' },
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    return { drained, newerSha, merged: isAncestor(newerSha, fixture.getBranchSha(fixture.leaderBranch)) };
  }

  /** A rebase onto `target` that stops at its first step. */
  function stopRebase(cwd: string, target: string): void {
    expect(() => git(cwd, 'rebase', '--exec', 'false', target)).toThrow();
  }

  it('merges new work on a retired base after the worker aborted a rebase between owners', async () => {
    const result = await runAfterHandoff('aborted', ({ worktreePath }) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        stopRebase(worktreePath, fixture.leaderBranch);
        writeFileSync(join(worktreePath, 'during.txt'), `attempt ${attempt}\n`);
        git(worktreePath, 'add', 'during.txt');
        git(worktreePath, 'commit', '-qm', 'commit made during the rebase');
        git(worktreePath, 'rebase', '--abort');
      }
    });
    expect(result.drained.unmerged).toEqual([]);
    expect(result.merged).toBe(true);
    expect(existsSync(join(fixture.repoRoot, 'during.txt'))).toBe(false);
  }, 30_000);

  it('merges new work on a retired base after a rebase that left the commits in place', async () => {
    const result = await runAfterHandoff('kept', ({ worktreePath }) => {
      git(worktreePath, 'rebase', '--exec', 'true', 'HEAD~1');
    });
    expect(result.drained.unmerged).toEqual([]);
    expect(result.merged).toBe(true);
  }, 30_000);

  it('holds a worker that took a removed leader commit after an aborted rebase', async () => {
    const result = await runAfterHandoff('aborted-removed', ({ repoRoot, worktreePath }) => {
      const kept = fixture.getBranchSha(fixture.leaderBranch);
      const removedSha = removedLeaderCommit(repoRoot);
      stopRebase(worktreePath, fixture.leaderBranch);
      git(worktreePath, 'rebase', '--abort');
      git(worktreePath, 'cherry-pick', removedSha);
      git(repoRoot, 'reset', '--hard', kept);
      expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    });
    expect(result.drained.unmerged).toEqual([{ workerName: fixture.workers[0]!.name, reason: 'worker-base-unknown' }]);
    expect(result.merged).toBe(false);
  }, 30_000);

  it('does not re-merge a removed leader commit the worker merged into its branch', async () => {
    const teamName = `merge-retired-merged-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    const removedSha = removedLeaderCommit(repoRoot);
    git(worker.worktreePath, 'merge', '-qm', 'take removed leader commit', removedSha);
    const mergedWorkerSha = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'reset', '--hard', ontoSha);
    expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha, kind: 'merge' },
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestor(mergedWorkerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(ontoSha);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
  }, 30_000);

  function installPostCheckout(repoRoot: string, script: string): void {
    const hooks = join(repoRoot, 'fixture-hooks');
    mkdirSync(hooks, { recursive: true });
    git(repoRoot, 'config', 'core.hooksPath', hooks);
    writeFileSync(join(hooks, 'post-checkout'), ['#!/bin/sh', script, 'exit 0', ''].join('\n'), { mode: 0o755 });
  }

  async function startScratchMergeFixture(teamName: string, reflogsOff: boolean) {
    const { repoRoot, worker } = await startRestartFixture(teamName);
    if (reflogsOff) disableReflogs(repoRoot);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const instanceId = randomUUID();
    const handle = await startOrchestrator(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name, base);
    const workerSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
    return { repoRoot, worker, base, workerSha, handle };
  }

  async function startOrchestrator(repoRoot: string, teamName: string, instanceId: string): Promise<OrchestratorHandle> {
    const handle = await startMergeOrchestrator({
      teamName, instanceId, repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    });
    active = handle;
    return handle;
  }

  it('advances the restored base after a rebase onto a newer leader tip during the scratch merge', async () => {
    const teamName = `merge-settle-rebase-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker, base, handle } = await startScratchMergeFixture(teamName, false);
    const marker = join(repoRoot, 'fixture-hooks', 'post-checkout.done');
    installPostCheckout(repoRoot, [
      `if test ! -f '${marker}'; then`,
      `  touch '${marker}'`,
      '  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `  cd '${repoRoot}'`,
      "  printf 'leader forward\\n' > forward.txt",
      '  git add -- forward.txt',
      "  git commit -q -m 'leader forward during merge'",
      `  cd '${worker.worktreePath}'`,
      `  git rebase ${fixture.leaderBranch}`,
      'fi',
    ].join('\n'));
    await handle.pollOnce();
    const forwardLeader = fixture.getBranchSha(fixture.leaderBranch);
    const rebasedWorkerSha = fixture.getBranchSha(worker.branch);
    expect(forwardLeader).not.toBe(base);
    expect(persistedState(repoRoot, teamName).verified?.bases?.[worker.name]).toBe(forwardLeader);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(rebasedWorkerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
    expect(isAncestor(forwardLeader, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
  }, 30_000);

  it('keeps the retired evidence and never merges a removed leader commit rebased during the scratch merge', async () => {
    const teamName = `merge-settle-rebase-removed-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker, base, handle } = await startScratchMergeFixture(teamName, true);
    const marker = join(repoRoot, 'fixture-hooks', 'post-checkout.done');
    installPostCheckout(repoRoot, [
      `if test ! -f '${marker}'; then`,
      `  touch '${marker}'`,
      '  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `  cd '${repoRoot}'`,
      "  printf 'removed\\n' > removed.txt",
      '  git add -- removed.txt',
      "  git commit -q -m 'removed leader commit'",
      `  cd '${worker.worktreePath}'`,
      `  git rebase ${fixture.leaderBranch}`,
      `  cd '${repoRoot}'`,
      `  git reset -q --hard '${base}'`,
      "  printf 'new leader\\n' > new-leader.txt",
      '  git add -- new-leader.txt',
      "  git commit -q -m 'leader after rewind'",
      'fi',
    ].join('\n'));
    await handle.pollOnce();
    const leaderAfter = fixture.getBranchSha(fixture.leaderBranch);
    const retired = persistedState(repoRoot, teamName).verified?.retiredBases?.[worker.name];
    expect(retired).toBeDefined();
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leaderAfter);
    expect(existsSync(join(repoRoot, 'removed.txt'))).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.bases?.[worker.name]).toBeUndefined();
  }, 30_000);

  it('holds plain new commits made during the scratch merge with reflogs off, because nothing shows how the worker moved', async () => {
    const teamName = `merge-settle-plain-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker, workerSha, handle } = await startScratchMergeFixture(teamName, true);
    const marker = join(repoRoot, 'fixture-hooks', 'post-checkout.done');
    installPostCheckout(repoRoot, [
      `if test ! -f '${marker}'; then`,
      `  touch '${marker}'`,
      '  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `  cd '${repoRoot}'`,
      "  printf 'leader forward\\n' > forward.txt",
      '  git add -- forward.txt',
      "  git commit -q -m 'leader forward during merge'",
      `  cd '${worker.worktreePath}'`,
      "  printf 'more\\n' > more.txt",
      '  git add -- more.txt',
      "  git commit -q -m 'worker commit during merge'",
      'fi',
    ].join('\n'));
    await handle.pollOnce();
    const forwardLeader = fixture.getBranchSha(fixture.leaderBranch);
    const newerWorkerSha = fixture.getBranchSha(worker.branch);
    expect(newerWorkerSha).not.toBe(workerSha);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(forwardLeader);
    expect(persistedState(repoRoot, teamName).verified?.bases?.[worker.name]).toBeUndefined();
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestor(newerWorkerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
  }, 30_000);

  it.each([
    ['has no reflog', 'none', true],
    ['has only later commits in its reflog', 'truncated', true],
    ['only committed and has no reflog', 'none', false],
  ])('holds a worker that %s after a retired merge whose publication was withdrawn and pruned (reflog: %s, moved: %s)', async (_name, reflog, moved) => {
    const teamName = `merge-retired-withdrawn-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'removed.txt', 'removed\n');
    if (moved) {
      git(repoRoot, 'merge', '-q', '--ff-only', worker.branch);
      writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
      git(repoRoot, 'add', 'leader.txt');
      git(repoRoot, 'commit', '-qm', 'leader after publish');
      git(worker.worktreePath, 'rebase', '-q', fixture.leaderBranch);
      git(repoRoot, 'reset', '-q', '--hard', base);
    }
    expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    for (const cwd of [repoRoot, worker.worktreePath]) {
      const log = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'logs', 'HEAD');
      rmSync(log, { force: true });
      if (reflog === 'truncated' && cwd === worker.worktreePath) writeFileSync(log, '');
    }
    if (reflog === 'none') git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha: base, kind: 'merge' },
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    for (let poll = 0; poll < 5; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(isAncestor(later, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
    expect(isAncestor(originalSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
  }, 30_000);

  it('merges a worker that ran reset --hard HEAD before committing after a retired merge', async () => {
    const teamName = `merge-retired-noop-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const ontoSha = fixture.getBranchSha(fixture.leaderBranch);
    await fixture.commitFile(worker.name, 'more.txt', 'more\n');
    git(worker.worktreePath, 'reset', '--hard', 'HEAD');
    const newerWorkerSha = await fixture.commitFile(worker.name, 'more2.txt', 'more2\n');
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha, kind: 'merge' },
    });
    const handle = await startHandle(repoRoot, teamName, instanceId);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(newerWorkerSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
  }, 30_000);

  /** The leader has the worker tip of the retired merge and a newer commit. The worker ran `move` and committed again. */
  async function moveAfterPublication(name: string, move: string[]) {
    const teamName = `merge-retired-${name}-${randomUUID().slice(0, 12)}`;
    const { repoRoot, worker } = await startRestartFixture(teamName);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    git(repoRoot, 'merge', '-q', '--ff-only', worker.branch);
    const commitInLeader = (file: string, text: string): void => {
      writeFileSync(join(repoRoot, file), text);
      git(repoRoot, 'add', file);
      git(repoRoot, 'commit', '-qm', `leader ${file}`);
    };
    commitInLeader('leader.txt', 'leader\n');
    git(worker.worktreePath, ...move.map((word) => (word === 'LEADER' ? fixture.leaderBranch : word)));
    const later = await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    const instanceId = randomUUID();
    writeRetiredState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch, workerName: worker.name,
      evidence: { baseSha: base, originalSha, ontoSha: base, kind: 'merge' },
    });
    const start = async (): Promise<OrchestratorHandle> => {
      const handle = await startHandle(repoRoot, teamName, instanceId);
      await handle.registerWorker(worker.name);
      await handle.pollOnce();
      return handle;
    };
    return { repoRoot, base, originalSha, later, commitInLeader, start };
  }

  it.each([
    ['fast-forwarded', ['merge', '-q', '--ff-only', 'LEADER']],
    ['reset', ['reset', '-q', '--hard', 'LEADER']],
  ])('merges new work of a worker that was %s to the newer leader after its retired merge was integrated', async (name, move) => {
    const { later, start } = await moveAfterPublication(name, move);
    const handle = await start();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(later, fixture.getBranchSha(fixture.leaderBranch))).toBe(true);
  }, 30_000);

  it.each([
    ['fast-forwarded', ['merge', '-q', '--ff-only', 'LEADER']],
    ['rebased in place', ['rebase', '-q', '--exec', 'true', 'HEAD~1']],
  ])('does not bring back an integrated merge that the leader withdrew after the worker was %s', async (name, move) => {
    const { repoRoot, base, originalSha, commitInLeader, start } = await moveAfterPublication(`withdrawn-${name.replaceAll(' ', '-')}`, move);
    // The new work conflicts, so only its base is settled.
    commitInLeader('later.txt', 'leader version\n');
    const handle = await start();
    git(repoRoot, 'reset', '-q', '--hard', base);
    expireUnreachableLeaderReflog(repoRoot, fixture.leaderBranch);
    git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', 'HEAD');
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    await handle.drainAndStop();
    active = undefined;
    expect(isAncestor(originalSha, fixture.getBranchSha(fixture.leaderBranch))).toBe(false);
  }, 30_000);
});
