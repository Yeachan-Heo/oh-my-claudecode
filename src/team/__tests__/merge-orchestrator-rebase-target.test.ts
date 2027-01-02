// Regression tests for the fan-out rebase target recorded before `git rebase <leader>`.
// The saved ontoSha can be stale when the leader moves between the snapshot and Git
// resolving the branch. Recovery must prove the target from the worker's HEAD reflog.
// Uses real git via the ephemeral git fixture.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';

describe('auto-merge rebase target proof', () => {
  let fixture: GitFixture;
  let handles: OrchestratorHandle[] = [];

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function isAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
        cwd: repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  function isAncestorOfLeader(repoRoot: string, leaderBranch: string, sha: string): boolean {
    return isAncestor(repoRoot, sha, `refs/heads/${leaderBranch}`);
  }

  function createForeignCommit(repoRoot: string, base: string, fileName: string, content: string): string {
    const foreignPath = join(repoRoot, '.omc', `foreign-${randomUUID().slice(0, 8)}`);
    git(repoRoot, 'worktree', 'add', '--detach', foreignPath, base);
    try {
      writeFileSync(join(foreignPath, fileName), content);
      git(foreignPath, 'add', fileName);
      git(foreignPath, 'commit', '-qm', 'foreign commit');
      return git(foreignPath, 'rev-parse', 'HEAD');
    } finally {
      git(repoRoot, 'worktree', 'remove', '--force', foreignPath);
    }
  }

  function abortRebase(worktreePath: string, onto: string): void {
    let failed = false;
    try {
      git(worktreePath, 'rebase', onto);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    git(worktreePath, 'rebase', '--abort');
  }

  afterEach(async () => {
    for (const handle of handles) {
      try {
        await handle.drainAndStop();
      } catch {
        // The test already stopped the service.
      }
    }
    handles = [];
    vi.unstubAllEnvs();
    await fixture?.cleanup();
  });

  /**
   * Build the persisted state left by an owner that snapshot ontoSha=L1, saw the leader move
   * to L2 before `git rebase leader` resolved it, and exited before saving a replacement base.
   */
  async function setupStaleRebase(teamName: string): Promise<{
    repoRoot: string;
    instanceId: string;
    config: OrchestratorConfig;
    leaderL1: string;
    leaderL2: string;
    originalSha: string;
    rebasedSha: string;
  }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader-l1.txt'), 'leader L1\n');
    git(repoRoot, 'add', 'leader-l1.txt');
    git(repoRoot, 'commit', '-qm', 'leader L1');
    const leaderL1 = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0];
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');

    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: originalSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: {
            baseSha: base,
            originalSha,
            ontoSha: leaderL1,
            kind: 'rebase',
          },
        },
      },
    }));

    writeFileSync(join(repoRoot, 'leader-l2.txt'), 'leader L2\n');
    git(repoRoot, 'add', 'leader-l2.txt');
    git(repoRoot, 'commit', '-qm', 'leader L2');
    const leaderL2 = git(repoRoot, 'rev-parse', 'HEAD');

    // Git resolves the leader branch target here, after the saved L1 snapshot.
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);
    const rebasedSha = git(worker.worktreePath, 'rev-parse', 'HEAD');
    expect(rebasedSha).not.toBe(originalSha);
    expect(isAncestor(repoRoot, leaderL2, rebasedSha)).toBe(true);

    const config: OrchestratorConfig = {
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 1_000,
    };
    return { repoRoot, instanceId, config, leaderL1, leaderL2, originalSha, rebasedSha };
  }

  it('does not merge leader L2 back after the stale rebase when the leader is reset to L1', async () => {
    const teamName = `rebase-stale-reset-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, leaderL1, leaderL2, rebasedSha } = await setupStaleRebase(teamName);
    git(repoRoot, 'reset', '--hard', leaderL1);

    const successor = await startMergeOrchestrator(config);
    handles.push(successor);
    await successor.registerWorker('worker-1');
    const drained = await successor.drainAndStop();
    handles = handles.filter((handle) => handle !== successor);

    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leaderL1);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, leaderL2)).toBe(false);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedSha)).toBe(false);
    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'),
      'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
    expect(persisted.verified?.bases?.['worker-1']).toBeUndefined();
    expect(persisted.verified?.retiredBases?.['worker-1']).toEqual(expect.objectContaining({ ontoSha: leaderL1 }));
  }, 30_000);

  it.each([false, true])('resumes a worker with unproven rebase evidence once the leader accepts by hand (restart: %s)', async (restart) => {
    const teamName = `rebase-accepted-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, leaderL1, rebasedSha } = await setupStaleRebase(teamName);
    const worker = fixture.workers[0];
    git(repoRoot, 'reset', '--hard', leaderL1);

    let owner = await startMergeOrchestrator({ ...config, drainTimeoutMs: 20_000 });
    handles.push(owner);
    await owner.registerWorker(worker.name);
    await owner.pollOnce();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leaderL1);

    // The leader merges the held tip itself, and the worker commits again before the next look.
    git(repoRoot, 'merge', '-q', '--no-edit', worker.branch);
    const newer = await fixture.commitFile(worker.name, 'newer.txt', 'newer work\n');
    if (restart) {
      handles = handles.filter((handle) => handle !== owner);
      await owner.drainAndStop({ handOff: true });
      owner = await startMergeOrchestrator({ ...config, drainTimeoutMs: 20_000 });
      handles.push(owner);
      await owner.registerWorker(worker.name);
    }
    await owner.pollOnce();
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedSha)).toBe(true);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, newer)).toBe(true);

    // The old evidence is settled: later work merges too, and nothing of it is saved.
    const last = await fixture.commitFile(worker.name, 'last.txt', 'last work\n');
    await owner.pollOnce();
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, last)).toBe(true);
    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { retiredBases?: Record<string, unknown> } };
    expect(persisted.verified?.retiredBases?.[worker.name]).toBeUndefined();
  }, 60_000);

  it('merges the rebased worker when the leader stays at L2', async () => {
    const teamName = `rebase-stale-forward-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, leaderL2, rebasedSha } = await setupStaleRebase(teamName);

    const successor = await startMergeOrchestrator(config);
    handles.push(successor);
    await successor.registerWorker('worker-1');
    const drained = await successor.drainAndStop();
    handles = handles.filter((handle) => handle !== successor);

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, leaderL2)).toBe(true);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedSha)).toBe(true);
  }, 30_000);

  it.each(['commit subject', 'quit'])('does not merge a foreign rebase target hidden by a later %s', async (kind) => {
    const teamName = `rebase-foreign-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, leaderL2 } = await setupStaleRebase(teamName);
    const { worktreePath, branch } = fixture.workers[0];
    if (kind === 'quit') {
      const foreign = createForeignCommit(repoRoot, leaderL2, 'worker.txt', 'foreign conflict\n');
      expect(() => git(worktreePath, 'rebase', foreign)).toThrow();
      git(worktreePath, 'rebase', '--quit');
      git(worktreePath, 'reset', '--hard');
      git(worktreePath, 'checkout', '-B', branch);
      git(worktreePath, 'commit', '--allow-empty', '-qm', 'work on top of the foreign commit');
    } else {
      const foreign = createForeignCommit(repoRoot, leaderL2, 'foreign.txt', 'foreign\n');
      git(worktreePath, 'rebase', foreign);
      git(worktreePath, 'commit', '--allow-empty', '-qm', 'handle (abort): returning to the menu');
    }

    const successor = await startMergeOrchestrator(config);
    handles.push(successor);
    await successor.registerWorker('worker-1');
    const drained = await successor.drainAndStop();
    handles = handles.filter((handle) => handle !== successor);

    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leaderL2);
  }, 30_000);

  async function setupFanOut(teamName: string): Promise<{
    repoRoot: string;
    instanceId: string;
    config: OrchestratorConfig;
    handle: OrchestratorHandle;
    base: string;
    worker1Sha: string;
    worker2Sha: string;
  }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const instanceId = randomUUID();
    const config: OrchestratorConfig = {
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    };
    const handle = await startMergeOrchestrator(config);
    handles.push(handle);
    await handle.registerWorker('worker-1', base);
    await handle.registerWorker('worker-2', base);
    const worker1Sha = await fixture.commitFile('worker-1', 'worker-1.txt', 'worker one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'worker-2.txt', 'worker two\n');
    return { repoRoot, instanceId, config, handle, base, worker1Sha, worker2Sha };
  }

  it('merges after an aborted foreign rebase and a successful fan-out rebase', async () => {
    const teamName = `rebase-abort-foreign-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle, worker1Sha, worker2Sha } = await setupFanOut(teamName);
    const foreign = createForeignCommit(repoRoot, base, 'worker-2.txt', 'foreign conflict\n');
    abortRebase(fixture.workers[1].worktreePath, foreign);
    expect(git(fixture.workers[1].worktreePath, 'rev-parse', 'HEAD')).toBe(worker2Sha);

    await handle.pollOnce();
    let rebasedWorker2Sha = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1].branch}`);
    if (!isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedWorker2Sha)) {
      await handle.pollOnce();
      rebasedWorker2Sha = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1].branch}`);
    }
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    expect(rebasedWorker2Sha).not.toBe(worker2Sha);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, worker1Sha)).toBe(true);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedWorker2Sha)).toBe(true);
  }, 30_000);

  it('merges after two aborted rebase attempts in a row', async () => {
    const teamName = `rebase-two-aborts-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle, worker2Sha } = await setupFanOut(teamName);
    const foreign = createForeignCommit(repoRoot, base, 'worker-2.txt', 'foreign conflict\n');
    abortRebase(fixture.workers[1].worktreePath, foreign);
    abortRebase(fixture.workers[1].worktreePath, foreign);
    expect(git(fixture.workers[1].worktreePath, 'rev-parse', 'HEAD')).toBe(worker2Sha);

    await handle.pollOnce();
    let rebasedWorker2Sha = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1].branch}`);
    if (!isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedWorker2Sha)) {
      await handle.pollOnce();
      rebasedWorker2Sha = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1].branch}`);
    }
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    expect(rebasedWorker2Sha).not.toBe(worker2Sha);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedWorker2Sha)).toBe(true);
  }, 30_000);

  it.each([
    ['a reset to its start', false, false],
    ['a reset to a commit before its start', true, false],
    ['git checkout -B at its start', false, true],
    ['git checkout -B at a commit before its start', true, true],
  ])('merges after a foreign rebase is discarded by %s and a fan-out rebase succeeds', async (_name, extraCommit, checkout) => {
    const teamName = `rebase-reset-foreign-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle, worker1Sha, worker2Sha } = await setupFanOut(teamName);
    const foreign = createForeignCommit(repoRoot, base, 'foreign.txt', 'foreign\n');
    const worker2Wt = fixture.workers[1].worktreePath;
    if (extraCommit) await fixture.commitFile(fixture.workers[1].name, 'extra.txt', 'discarded\n');
    // A clean rebase onto a non-leader commit, then discarded back to the original worker tip.
    git(worker2Wt, 'rebase', foreign);
    expect(isAncestor(repoRoot, foreign, git(worker2Wt, 'rev-parse', 'HEAD'))).toBe(true);
    if (checkout) git(worker2Wt, 'checkout', '-B', fixture.workers[1].branch, worker2Sha);
    else git(worker2Wt, 'reset', '--hard', worker2Sha);
    expect(git(worker2Wt, 'rev-parse', 'HEAD')).toBe(worker2Sha);

    await handle.pollOnce();
    let rebasedWorker2Sha = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1].branch}`);
    if (!isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedWorker2Sha)) {
      await handle.pollOnce();
      rebasedWorker2Sha = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1].branch}`);
    }
    const drained = await handle.drainAndStop();
    handles = handles.filter(entry => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, worker1Sha)).toBe(true);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rebasedWorker2Sha)).toBe(true);
    expect(isAncestor(repoRoot, foreign, rebasedWorker2Sha)).toBe(false);
  }, 30_000);

  it.each([
    ['the saved tip', false, false],
    ['a commit below the saved tip', true, false],
    ['the saved tip, and then to the foreign commit and back', false, true],
  ])('handles a finished foreign rebase that a reset discarded to %s', async (_name, below, foreignAgain) => {
    const teamName = `rebase-reset-saved-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle, worker2Sha } = await setupFanOut(teamName);
    const foreign = createForeignCommit(repoRoot, base, 'foreign.txt', 'foreign\n');
    const { name, worktreePath, branch } = fixture.workers[1];
    let saved = await fixture.commitFile(name, 'saved.txt', 'saved\n');
    if (below) await fixture.commitFile(name, 'later.txt', 'later\n');
    git(worktreePath, 'reset', '--hard', worker2Sha);
    git(worktreePath, 'rebase', foreign);
    git(worktreePath, 'reset', '--hard', saved);
    if (foreignAgain) {
      // HEAD had the foreign commit again after the first reset; only the last reset discarded it.
      git(worktreePath, 'reset', '--hard', foreign);
      git(worktreePath, 'reset', '--hard', saved);
    }
    saved = git(worktreePath, 'rev-parse', 'HEAD');

    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    handles = handles.filter(entry => entry !== handle);
    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, git(repoRoot, 'rev-parse', `refs/heads/${branch}`))).toBe(true);
    expect(existsSync(join(repoRoot, 'saved.txt'))).toBe(true);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, foreign)).toBe(false);
  });

  it.each([
    ['directly', false],
    ['after returning to the attempt start', true],
  ])('keeps a foreign rebase target when reset moved onto it %s', async (_name, returnFirst) => {
    const teamName = `rebase-reset-elsewhere-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle, worker2Sha } = await setupFanOut(teamName);
    const foreign = createForeignCommit(repoRoot, base, 'foreign.txt', 'foreign\n');
    const worker2Wt = fixture.workers[1].worktreePath;
    git(worker2Wt, 'rebase', foreign);
    if (returnFirst) git(worker2Wt, 'reset', '--hard', worker2Sha);
    // Reset onto the foreign target itself, not the attempt's original worker tip.
    git(worker2Wt, 'reset', '--hard', foreign);

    await handle.pollOnce();
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    handles = handles.filter(entry => entry !== handle);

    expect(drained.unmerged).toEqual([{ workerName: 'worker-2', reason: 'worker-base-unknown' }]);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, foreign)).toBe(false);
  }, 30_000);

  it('keeps a reset-back attempt when its rewritten commits remain in worker history', async () => {
    const teamName = `rebase-reset-back-${randomUUID().slice(0, 12)}`;
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader-old.txt'), 'leader old\n');
    git(repoRoot, 'add', 'leader-old.txt');
    git(repoRoot, 'commit', '-qm', 'leader old');
    const leaderOld = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0];
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);
    const rewrittenSha = git(worker.worktreePath, 'rev-parse', 'HEAD');
    expect(rewrittenSha).not.toBe(originalSha);
    // Reset away from the rewrite, then put the rewritten commit back into the worker's history.
    git(worker.worktreePath, 'reset', '--hard', originalSha);
    git(worker.worktreePath, 'reset', '--hard', rewrittenSha);
    writeFileSync(join(repoRoot, 'leader-new.txt'), 'leader new\n');
    git(repoRoot, 'add', 'leader-new.txt');
    git(repoRoot, 'commit', '-qm', 'leader new');
    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: originalSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: {
            baseSha: base, originalSha, ontoSha: leaderOld, kind: 'rebase',
          },
        },
      },
    }));
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    handles.push(handle);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    handles = handles.filter(entry => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, rewrittenSha)).toBe(true);
  }, 30_000);

  it.each(['returning to refs/heads/worker', 'updating HEAD'])('restores the base when an aborted rebase returns to the same worker tip (%s)', async (abortText) => {
    const teamName = `rebase-abort-same-tip-${randomUUID().slice(0, 12)}`;
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader-advance.txt'), 'leader advance\n');
    git(repoRoot, 'add', 'leader-advance.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const leader = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0];
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
    const foreign = createForeignCommit(repoRoot, base, 'worker.txt', 'foreign conflict\n');
    abortRebase(worker.worktreePath, foreign);
    expect(git(worker.worktreePath, 'rev-parse', 'HEAD')).toBe(originalSha);
    // Git versions word this entry differently.
    const headLog = resolve(worker.worktreePath, git(worker.worktreePath, 'rev-parse', '--git-path', 'logs/HEAD'));
    const log = readFileSync(headLog, 'utf-8');
    expect(log).toMatch(/\(abort\): .*/);
    writeFileSync(headLog, log.replace(/\(abort\): .*/g, `(abort): ${abortText}`));

    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: originalSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: {
            baseSha: base,
            originalSha,
            ontoSha: leader,
            kind: 'rebase',
          },
        },
      },
    }));
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    handles.push(handle);
    await handle.registerWorker(worker.name);
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, originalSha)).toBe(true);
  }, 30_000);
});
