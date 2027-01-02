import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  armed: false,
  triggered: false,
  workerWorktree: '',
  rebaseStatePath: '',
}));

async function withStatFault(importOriginal: () => Promise<Record<string, unknown>>) {
  const actual = await importOriginal();
  const realStatSync = actual.statSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    statSync: (...args: unknown[]) => {
      if (fault.armed && String(args[0]) === fault.rebaseStatePath) {
        fault.armed = false;
        fault.triggered = true;
        throw Object.assign(new Error('EIO: injected rebase-state read failure'), { code: 'EIO' });
      }
      return realStatSync(...args);
    },
  };
}

vi.mock('node:fs', withStatFault);
vi.mock('fs', withStatFault);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const realExecFileSync = actual.execFileSync;
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof realExecFileSync>) => {
      const [command, commandArgs, options] = args as [string, string[] | undefined, { cwd?: string } | undefined];
      if (command === 'git' && commandArgs?.[0] === 'rebase'
          && options?.cwd && options.cwd === fault.workerWorktree) {
        fault.armed = true;
      }
      return realExecFileSync(...args);
    }) as typeof realExecFileSync,
  };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const realExecFileSync = actual.execFileSync;
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof realExecFileSync>) => {
      const [command, commandArgs, options] = args as [string, string[] | undefined, { cwd?: string } | undefined];
      if (command === 'git' && commandArgs?.[0] === 'rebase'
          && options?.cwd && options.cwd === fault.workerWorktree) {
        fault.armed = true;
      }
      return realExecFileSync(...args);
    }) as typeof realExecFileSync,
  };
});

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('retired rebase base evidence survives a transient metadata read failure', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.armed = false;
    fault.triggered = false;
    fault.workerWorktree = '';
    fault.rebaseStatePath = '';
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

  function isAncestorOfLeader(sha: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, `refs/heads/${fixture.leaderBranch}`], {
        cwd: fixture.repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  it('restores the peer base after EIO on the refused-rebase state read and merges the peer', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `retired-base-${randomUUID()}`;
    fixture = await createGitFixture({ workerCount: 2, teamName });
    const repoRoot = fixture.repoRoot;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    await handle.registerWorker('worker-1', base);
    await handle.registerWorker('worker-2', base);
    const worker1Sha = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'w2.txt', 'two\n');

    const worker2 = fixture.workers.find(worker => worker.name === 'worker-2')!;
    const gitDir = git(worker2.worktreePath, 'rev-parse', '--absolute-git-dir');
    fault.workerWorktree = worker2.worktreePath;
    fault.rebaseStatePath = join(gitDir, 'rebase-merge');
    // A refused rebase leaves rebaseStateDir() reading this worktree's metadata.
    writeFileSync(join(worker2.worktreePath, 'README.md'), '# dirty tracked file\n');

    await handle.pollOnce();
    expect(fault.triggered).toBe(true);
    expect(isAncestorOfLeader(worker1Sha)).toBe(true);

    // Clear the fault condition, then let later polls verify and restore the retired base.
    git(worker2.worktreePath, 'checkout', '--', 'README.md');
    for (let attempt = 0; attempt < 5 && !isAncestorOfLeader(worker2Sha); attempt += 1) {
      await handle.pollOnce();
    }
    expect(isAncestorOfLeader(worker2Sha)).toBe(true);
    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
    expect(persisted.verified?.bases?.['worker-2']).toBe(worker2Sha);
    expect(persisted.verified?.retiredBases?.['worker-2']).toBeUndefined();
  }, 30_000);

  it('does not restore a retired base after an idle peer was fast-forwarded and the leader rewound', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `ff-rewind-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = fixture.repoRoot;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'removed.txt'), 'removed by leader rewind\n');
    git(repoRoot, 'add', 'removed.txt');
    git(repoRoot, 'commit', '-qm', 'removed worker commit');
    const oldLeader = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    // The idle peer was fast-forwarded to the merged leader tip before the owner exited.
    git(worker.worktreePath, 'reset', '--hard', oldLeader);
    // The leader was rewound after the owner exited, before the replacement base was saved.
    git(repoRoot, 'reset', '--hard', base);
    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: oldLeader },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: { [worker.name]: { baseSha: base, originalSha: base, ontoSha: oldLeader } },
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
    active = handle;
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
    expect(isAncestorOfLeader(oldLeader)).toBe(false);
    const persisted = JSON.parse(readFileSync(join(stateDir, 'auto-merge-state.json'), 'utf-8')) as {
      verified?: { bases?: Record<string, string> };
    };
    expect(persisted.verified?.bases?.[worker.name]).toBeUndefined();
  }, 30_000);

  it('promotes a published worker tip so a later leader rewind cannot republish removed work', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `published-rewind-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = fixture.repoRoot;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader');
    const leaderBeforeMerge = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const publishedSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    // The owner published this merge and exited before saving the replacement base.
    git(repoRoot, 'merge', '--no-ff', '-m', 'merge worker', publishedSha);
    const mergedLeader = fixture.getBranchSha(fixture.leaderBranch);
    // The worker commits again before the successor reconciles the retired base.
    const newerWorkerSha = await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: publishedSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: {
            baseSha: base, originalSha: publishedSha, ontoSha: leaderBeforeMerge, kind: 'merge',
          },
        },
      },
    }));
    // Block the next leader advance with a dirty leader worktree so the recovered base stays.
    writeFileSync(join(repoRoot, 'README.md'), '# local edit\n');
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
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(mergedLeader);
    const persisted = JSON.parse(readFileSync(
      join(stateDir, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { bases?: Record<string, string> } };
    expect(persisted.verified?.bases?.[worker.name]).toBe(publishedSha);

    // The blocker clears and the leader is rewound to before publication.
    git(repoRoot, 'checkout', '--', 'README.md');
    git(repoRoot, 'reset', '--hard', leaderBeforeMerge);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leaderBeforeMerge);
    expect(isAncestorOfLeader(publishedSha)).toBe(false);
    expect(isAncestorOfLeader(newerWorkerSha)).toBe(false);
  }, 30_000);

  it('verifies persisted retired-base evidence after a restart before merging', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `restart-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = fixture.repoRoot;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader');
    const leader = fixture.getBranchSha(fixture.leaderBranch);
    const workerSha = await fixture.commitFile('worker-1', 'w.txt', 'worker\n');
    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { 'worker-1': workerSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: { 'worker-1': { baseSha: base, originalSha: workerSha, ontoSha: leader } },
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
    active = handle;
    // Worktree metadata may still name a base; persisted retirement evidence must be verified instead.
    await handle.registerWorker('worker-1', leader);
    await handle.pollOnce();
    expect(isAncestorOfLeader(workerSha)).toBe(true);
    expect(isAncestorOfLeader(leader)).toBe(true);
  }, 30_000);

  it('keeps merge retirement evidence when the leader reflog cannot prove publication', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `retired-reflog-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = fixture.repoRoot;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const workerSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    for (const cwd of [repoRoot, worker.worktreePath]) {
      const logged = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(logged) ? logged : join(cwd, logged), { force: true });
    }
    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    const retired = { baseSha: base, originalSha: workerSha, ontoSha: base, kind: 'merge' as const };
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: workerSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: { [worker.name]: retired },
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
    active = handle;
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    active = undefined;
    const persisted = JSON.parse(readFileSync(
      join(stateDir, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { retiredBases?: Record<string, unknown> } };
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(persisted.verified?.retiredBases?.[worker.name]).toEqual(retired);
  }, 30_000);
});
