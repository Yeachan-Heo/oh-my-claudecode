// Regression: registration must not treat an unprobed rebase state directory as proof
// that a worker's base is still usable. A fenced pending base waits for the probe to succeed.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  armed: false,
  path: '',
  triggered: 0,
  tipArmed: false,
  tipRef: '',
  tipTriggered: 0,
}));

async function withStatFault(importOriginal: () => Promise<Record<string, unknown>>) {
  const actual = await importOriginal();
  const realStatSync = actual.statSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    statSync: (...args: unknown[]) => {
      if (fault.armed && String(args[0]) === fault.path) {
        fault.armed = false;
        fault.triggered += 1;
        throw Object.assign(new Error('EIO: injected rebase-state stat failure'), { code: 'EIO' });
      }
      return realStatSync(...args);
    },
  };
}

async function withTipFault(importOriginal: () => Promise<Record<string, unknown>>) {
  const actual = await importOriginal();
  const realExecFileSync = actual.execFileSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => {
      const [command, commandArgs] = args as [string, string[] | undefined];
      if (fault.tipArmed && command === 'git' && commandArgs?.[0] === 'rev-parse' && commandArgs[1] === fault.tipRef) {
        fault.tipArmed = false;
        fault.tipTriggered += 1;
        throw Object.assign(new Error('EIO: injected worker tip read failure'), { code: 'EIO' });
      }
      return realExecFileSync(...args);
    },
  };
}

vi.mock('node:fs', withStatFault);
vi.mock('fs', withStatFault);
vi.mock('node:child_process', withTipFault);
vi.mock('child_process', withTipFault);

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('worker registration when the rebase-state probe fails', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.armed = false;
    fault.path = '';
    fault.triggered = 0;
    fault.tipArmed = false;
    fault.tipRef = '';
    fault.tipTriggered = 0;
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

  function isAncestorOfLeader(ancestor: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', ancestor, `refs/heads/${fixture.leaderBranch}`], {
        cwd: fixture.repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  async function setupPausedRebase(teamName: string) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'shared.txt'), 'leader\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-qm', 'leader work that will be removed');
    const removedLeaderTip = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
    expect(() => git(worker.worktreePath, 'rebase', fixture.leaderBranch)).toThrow();
    const gitDir = git(worker.worktreePath, 'rev-parse', '--absolute-git-dir');
    const rebaseStatePath = join(gitDir, 'rebase-merge');
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    return { repoRoot, base, worker, rebaseStatePath, removedLeaderTip, config };
  }

  async function finishRebaseAndRewindLeader(
    worker: GitFixture['workers'][number], repoRoot: string, base: string,
  ): Promise<string> {
    writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
    git(worker.worktreePath, 'add', 'shared.txt');
    git(worker.worktreePath, 'rebase', '--continue');
    const rewritten = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'reset', '--hard', base);
    return rewritten;
  }

  it('does not restore removed leader commits after a failed rebase-state probe', async () => {
    const teamName = `register-probe-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, rebaseStatePath, removedLeaderTip, config } = await setupPausedRebase(teamName);
    const handle = await startMergeOrchestrator(config);
    active = handle;
    fault.path = rebaseStatePath;
    fault.armed = true;
    await handle.registerWorker(worker.name, base);
    expect(fault.triggered).toBe(1);

    // The worker finishes before the next poll, and the leader is rewound to drop its commit.
    const rewritten = await finishRebaseAndRewindLeader(worker, repoRoot, base);
    expect(isAncestorOfLeader(rewritten)).toBe(false);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(removedLeaderTip)).toBe(false);
    expect(isAncestorOfLeader(rewritten)).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('does not restore removed leader commits with a healthy rebase-state probe (control)', async () => {
    const teamName = `register-control-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, removedLeaderTip, config } = await setupPausedRebase(teamName);
    const handle = await startMergeOrchestrator(config);
    active = handle;
    await handle.registerWorker(worker.name, base);
    const rewritten = await finishRebaseAndRewindLeader(worker, repoRoot, base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    await handle.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(removedLeaderTip)).toBe(false);
    expect(isAncestorOfLeader(rewritten)).toBe(false);
    expect(isAncestorOfLeader(base)).toBe(true);
  }, 30_000);

  it('does not restore removed leader commits when the initial worker-tip read fails', async () => {
    const teamName = `register-tip-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, removedLeaderTip, config } = await setupPausedRebase(teamName);
    const handle = await startMergeOrchestrator(config);
    active = handle;
    fault.tipRef = `refs/heads/${worker.branch}`;
    fault.tipArmed = true;
    await handle.registerWorker(worker.name, base);
    expect(fault.tipTriggered).toBe(1);

    const rewritten = await finishRebaseAndRewindLeader(worker, repoRoot, base);
    expect(isAncestorOfLeader(rewritten)).toBe(false);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(removedLeaderTip)).toBe(false);
    expect(isAncestorOfLeader(rewritten)).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it('persists a fenced registration base so a successor can resolve it after the owner exits', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `register-pending-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const workerSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    const gitDir = git(worker.worktreePath, 'rev-parse', '--absolute-git-dir');
    const instanceId = randomUUID();
    const config = {
      teamName, instanceId, repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const statePath = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');

    const first = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    active = first;
    fault.path = join(gitDir, 'rebase-merge');
    fault.armed = true;
    await first.registerWorker(worker.name, base);
    expect(fault.triggered).toBe(1);
    const persisted = JSON.parse(readFileSync(statePath, 'utf-8')) as {
      verified?: {
        bases?: Record<string, string>;
        pendingBases?: Record<string, { baseSha: string; originalSha?: string }>;
      };
    };
    expect(persisted.verified?.bases?.[worker.name]).toBeUndefined();
    expect(persisted.verified?.pendingBases?.[worker.name]).toEqual({
      baseSha: base, originalSha: workerSha, leaderSha: fixture.getBranchSha(fixture.leaderBranch), leaderLog: expect.any(String),
    });

    // Stop the first owner without processing the worker, leaving the saved snapshot as after a crash.
    await first.drainAndStop();
    active = undefined;
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(workerSha)).toBe(true);
  }, 30_000);

  it('checks a fenced base again when a second rebase starts before the next poll', async () => {
    const teamName = `register-second-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, worker, rebaseStatePath, removedLeaderTip, config } = await setupPausedRebase(teamName);
    const handle = await startMergeOrchestrator(config);
    active = handle;
    fault.path = rebaseStatePath;
    fault.armed = true;
    await handle.registerWorker(worker.name, base);
    expect(fault.triggered).toBe(1);

    await finishRebaseAndRewindLeader(worker, repoRoot, base);
    writeFileSync(join(repoRoot, 'shared.txt'), 'new leader\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-qm', 'new leader work');
    expect(() => git(worker.worktreePath, 'rebase', fixture.leaderBranch)).toThrow();
    await handle.pollOnce();
    git(worker.worktreePath, 'rebase', '--abort');
    // Make the merge clean, so only the base check can stop it.
    git(repoRoot, 'reset', '--hard', base);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(removedLeaderTip)).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);

  it.each([
    ['stays blocked when the leader then removes the rebased-onto work', true],
    ['merges when the leader keeps that work', false],
  ])('a rebase finished while no owner was running %s', async (_name, rewind) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `register-down-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    active = first;
    await first.registerWorker(worker.name, base);
    await first.drainAndStop();
    active = undefined;

    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    const leaderWork = fixture.getBranchSha(fixture.leaderBranch);
    git(worker.worktreePath, 'rebase', fixture.leaderBranch);
    const rewritten = fixture.getBranchSha(worker.branch);
    if (rewind) git(repoRoot, 'reset', '--hard', base);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(leaderWork)).toBe(!rewind);
    expect(isAncestorOfLeader(rewritten)).toBe(!rewind);
    expect(drained.unmerged).toEqual(rewind ? [{ workerName: worker.name, reason: 'worker-base-unknown' }] : []);
  }, 30_000);

  it('merges a new worker after one failed read of its branch', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `register-tipread-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const workerSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    const handle = await startMergeOrchestrator({
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    });
    active = handle;
    fault.tipRef = `refs/heads/${worker.branch}`;
    fault.tipArmed = true;
    await handle.registerWorker(worker.name, base);
    expect(fault.tipTriggered).toBe(1);

    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(workerSha)).toBe(true);
  }, 30_000);

  it('registers and merges a worker with no rebase after a transient probe failure', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `register-norebase-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const workerSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    const gitDir = git(worker.worktreePath, 'rev-parse', '--absolute-git-dir');
    const handle = await startMergeOrchestrator({
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    });
    active = handle;
    fault.path = join(gitDir, 'rebase-merge');
    fault.armed = true;
    await handle.registerWorker(worker.name, base);
    expect(fault.triggered).toBe(1);

    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
    expect(isAncestorOfLeader(workerSha)).toBe(true);
  }, 30_000);

  it.each([
    ['holds a worker', 'rebase-state', false],
    ['holds a worker', 'worker-tip', false],
    ['holds removed leader work', 'rebase-state', true],
    ['holds removed leader work', 'worker-tip', true],
  ])('%s without HEAD reflogs when the first %s read failed and the owner then exited (leader moved back: %s)', async (_name, failure, rewind) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `register-noreflog-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    const leaderWork = fixture.getBranchSha(fixture.leaderBranch);
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    for (const cwd of [repoRoot, worker.worktreePath]) {
      const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
    }
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    active = first;
    if (failure === 'rebase-state') {
      fault.path = join(git(worker.worktreePath, 'rev-parse', '--absolute-git-dir'), 'rebase-merge');
      fault.armed = true;
    } else {
      fault.tipRef = `refs/heads/${worker.branch}`;
      fault.tipArmed = true;
    }
    await first.registerWorker(worker.name, base);
    expect(fault.triggered + fault.tipTriggered).toBe(1);
    await first.drainAndStop();
    active = undefined;

    if (rewind) {
      // The worker takes the leader's work without a rewrite, and the leader then drops it.
      git(worker.worktreePath, 'merge', '--ff-only', leaderWork);
      git(repoRoot, 'reset', '--hard', base);
    }
    const workerSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker(worker.name, base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestorOfLeader(workerSha)).toBe(false);
    expect(isAncestorOfLeader(leaderWork)).toBe(!rewind);
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
  }, 30_000);
});
