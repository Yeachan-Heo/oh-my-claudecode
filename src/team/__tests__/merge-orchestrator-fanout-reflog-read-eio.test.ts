// Regression: a failed HEAD reflog read right after a clean fan-out rebase must not
// permanently strand the rebased worker's base when HEAD reflogs are disabled.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  armed: false,
  hits: 0,
  failWorkerTipFor: '',
  workerTipHits: 0,
  beforeRebase: undefined as (() => void) | undefined,
}));

async function withHeadReflogReadFault(importOriginal: () => Promise<unknown>) {
  const actual = await importOriginal() as typeof import('node:fs');
  const realReadFileSync = actual.readFileSync;
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      const path = String(args[0]);
      if (fault.armed && (path.endsWith('/logs/HEAD') || path.endsWith('\\logs\\HEAD'))) {
        fault.hits += 1;
        throw Object.assign(new Error('EIO: injected HEAD reflog read failure'), { code: 'EIO' });
      }
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
  };
}
vi.mock('node:fs', withHeadReflogReadFault);
vi.mock('fs', withHeadReflogReadFault);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) => {
      const gitArgs = args[1];
      if (fault.beforeRebase && args[0] === 'git' && Array.isArray(gitArgs) && gitArgs[0] === 'rebase') {
        const run = fault.beforeRebase;
        fault.beforeRebase = undefined;
        run();
      }
      if (fault.failWorkerTipFor && args[0] === 'git' && Array.isArray(gitArgs)
          && gitArgs[0] === 'rev-parse' && gitArgs[1] === `refs/heads/${fault.failWorkerTipFor}`) {
        fault.failWorkerTipFor = '';
        fault.workerTipHits += 1;
        throw new Error('git rev-parse worker tip failed transiently');
      }
      return actual.execFileSync(...args);
    }) as typeof actual.execFileSync,
  };
});

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a clean fan-out rebase keeps its base retryable after a HEAD reflog read failure', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.armed = false;
    fault.hits = 0;
    fault.failWorkerTipFor = '';
    fault.workerTipHits = 0;
    fault.beforeRebase = undefined;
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

  function leaderSha(repoRoot: string, branch: string): string {
    return git(repoRoot, 'rev-parse', `refs/heads/${branch}`);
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

  function disableHeadReflogs(repoRoot: string): void {
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    for (const cwd of [repoRoot, ...fixture.workers.map((worker) => worker.worktreePath)]) {
      const reported = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(reported) ? reported : join(cwd, reported), { force: true });
    }
  }

  function persistedState(repoRoot: string, teamName: string): {
    verified?: { retiredBases?: Record<string, Record<string, unknown>> };
  } {
    return JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { retiredBases?: Record<string, Record<string, unknown>> } };
  }

  async function startFanOut(teamName: string) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 2, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const handle = await startMergeOrchestrator(config);
    active = handle;
    await handle.registerWorker('worker-1', base);
    await handle.registerWorker('worker-2', base);
    const worker1Sha = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'w2.txt', 'two\n');
    const worker2 = fixture.workers[1]!;
    return { repoRoot, base, config, handle, worker1Sha, worker2Sha, worker2 };
  }

  it('merges the rebased peer on a later healthy poll', async () => {
    const teamName = `fanout-reflog-eio-${randomUUID().slice(0, 12)}`;
    const { repoRoot, handle, worker2Sha, worker2 } = await startFanOut(teamName);
    fault.armed = true;
    await handle.pollOnce();
    expect(fault.hits).toBeGreaterThan(0);
    fault.armed = false;

    const rebasedSha = fixture.getBranchSha(worker2.branch);
    expect(rebasedSha).not.toBe(worker2Sha);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.[worker2.name]).toMatchObject({
      kind: 'rebase',
      observed: true,
    });
    for (let poll = 0; poll < 4 && !isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch)); poll += 1) {
      await handle.pollOnce();
    }
    expect(isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it('merges the rebased peer after the owner exits and a successor registers', async () => {
    const teamName = `fanout-reflog-eio-handoff-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, handle, worker2Sha, worker2 } = await startFanOut(teamName);
    fault.armed = true;
    await handle.pollOnce();
    expect(fault.hits).toBeGreaterThan(0);
    const rebasedSha = fixture.getBranchSha(worker2.branch);
    expect(rebasedSha).not.toBe(worker2Sha);

    await handle.drainAndStop({ handOff: true });
    active = undefined;
    fault.armed = false;
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1');
    await successor.registerWorker('worker-2');
    for (let poll = 0; poll < 4 && !isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch)); poll += 1) {
      await successor.pollOnce();
    }
    expect(isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const drained = await successor.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it('still holds the worker when the leader moved back past the rebase target', async () => {
    const teamName = `fanout-reflog-eio-rewind-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle, worker2 } = await startFanOut(teamName);
    fault.armed = true;
    await handle.pollOnce();
    expect(fault.hits).toBeGreaterThan(0);
    fault.armed = false;
    const rebasedSha = fixture.getBranchSha(worker2.branch);
    git(repoRoot, 'update-ref', `refs/heads/${fixture.leaderBranch}`, base);

    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;

    expect(leaderSha(repoRoot, fixture.leaderBranch)).toBe(base);
    expect(isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(drained.unmerged).toContainEqual({ workerName: worker2.name, reason: 'worker-base-unknown' });
  }, 30_000);

  it('still holds the worker when the branch was rewritten after the rebase', async () => {
    const teamName = `fanout-reflog-eio-rewrite-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle, worker2 } = await startFanOut(teamName);
    fault.armed = true;
    await handle.pollOnce();
    expect(fault.hits).toBeGreaterThan(0);
    fault.armed = false;
    git(worker2.worktreePath, 'reset', '--hard', base);
    const rewrittenSha = await fixture.commitFile(worker2.name, 'late.txt', 'late\n');

    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;

    expect(isAncestor(repoRoot, rewrittenSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(drained.unmerged).toContainEqual({ workerName: worker2.name, reason: 'worker-base-unknown' });
  }, 30_000);

  it('does not bring back leader work the rebase picked up after the leader tip was read', async () => {
    const teamName = `fanout-reflog-eio-moved-${randomUUID().slice(0, 12)}`;
    const { repoRoot, handle, worker1Sha, worker2 } = await startFanOut(teamName);
    // The leader advances between the recorded tip and the target Git resolves for the rebase.
    const ref = `refs/heads/${fixture.leaderBranch}`;
    fault.beforeRebase = () => {
      git(repoRoot, 'update-ref', ref, git(repoRoot, 'commit-tree', `${ref}^{tree}`, '-p', ref, '-m', 'extra'));
    };
    fault.armed = true;
    await handle.pollOnce();
    expect(fault.hits).toBeGreaterThan(0);
    fault.armed = false;
    const extra = leaderSha(repoRoot, fixture.leaderBranch);
    const before = git(repoRoot, 'rev-parse', `${extra}^`);
    expect(git(repoRoot, 'log', '-1', '--format=%s', extra)).toBe('extra');
    expect(isAncestor(repoRoot, worker1Sha, before)).toBe(true);
    expect(isAncestor(repoRoot, extra, fixture.getBranchSha(worker2.branch))).toBe(true);

    git(repoRoot, 'update-ref', ref, before);
    for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(isAncestor(repoRoot, extra, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(drained.unmerged).toContainEqual({ workerName: worker2.name, reason: 'worker-base-unknown' });
  }, 30_000);

  it('retains the completed rebase when the worker-tip read fails right after Git finishes', async () => {
    const teamName = `fanout-reflog-eio-worker-tip-${randomUUID().slice(0, 12)}`;
    const { repoRoot, handle, worker2Sha, worker2 } = await startFanOut(teamName);
    fault.beforeRebase = () => {
      fault.failWorkerTipFor = worker2.branch;
    };
    await handle.pollOnce();
    expect(fault.workerTipHits).toBe(1);
    const rebasedSha = fixture.getBranchSha(worker2.branch);
    expect(rebasedSha).not.toBe(worker2Sha);

    for (let poll = 0; poll < 5 && !isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch)); poll += 1) {
      await handle.pollOnce();
    }
    expect(isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it('retains the completed rebase across an owner handoff after the worker-tip read fails', async () => {
    const teamName = `fanout-reflog-eio-worker-tip-handoff-${randomUUID().slice(0, 12)}`;
    const { repoRoot, config, handle, worker2Sha, worker2 } = await startFanOut(teamName);
    fault.beforeRebase = () => {
      fault.failWorkerTipFor = worker2.branch;
    };
    await handle.pollOnce();
    expect(fault.workerTipHits).toBe(1);
    const rebasedSha = fixture.getBranchSha(worker2.branch);
    expect(rebasedSha).not.toBe(worker2Sha);

    await handle.drainAndStop({ handOff: true });
    active = undefined;
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1');
    await successor.registerWorker('worker-2');
    for (let poll = 0; poll < 4 && !isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch)); poll += 1) {
      await successor.pollOnce();
    }
    expect(isAncestor(repoRoot, rebasedSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const drained = await successor.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
  }, 30_000);
});
