// Regression: after the leader ref has taken the merge commit, a failed leader-tip read
// must not restore the pre-merge base, or a later leader rewind would re-merge removed history.

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  armed: false,
  failAfterUpdateRef: false,
  leaderUnreadableAfterFailure: false,
  leaderUnreadable: false,
  triggers: 0,
}));

function wrapExecFileSync(actual: { execFileSync: typeof execFileSync }): typeof execFileSync {
  const realExecFileSync = actual.execFileSync;
  return ((...args: Parameters<typeof realExecFileSync>) => {
    const [command, commandArgs, options] = args as [string, string[] | undefined, { input?: unknown } | undefined];
    const readsLeader = command === 'git' && commandArgs?.[0] === 'rev-parse'
      && commandArgs.length === 2 && commandArgs[1]?.startsWith('refs/heads/');
    if (fault.leaderUnreadable && readsLeader) {
      throw Object.assign(new Error('EIO: injected leader-tip read failure'), { code: 'EIO' });
    }
    if (fault.armed && readsLeader) {
      fault.armed = false;
      fault.triggers += 1;
      throw Object.assign(new Error('EIO: injected leader-tip read failure'), { code: 'EIO' });
    }
    const result = realExecFileSync(...args);
    // Updates of the private merged-tip refs are not leader updates.
    if (command === 'git' && commandArgs?.[0] === 'update-ref'
        && (commandArgs.some(arg => arg.startsWith('refs/heads/')) || String(options?.input ?? '').includes('update refs/heads/'))) {
      if (fault.failAfterUpdateRef) {
        fault.failAfterUpdateRef = false;
        fault.leaderUnreadable = fault.leaderUnreadableAfterFailure;
        fault.triggers += 1;
        throw Object.assign(new Error('EIO: injected failure after leader ref update'), { code: 'EIO' });
      }
      fault.armed = true;
    }
    return result;
  }) as typeof realExecFileSync;
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: wrapExecFileSync(actual) };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: wrapExecFileSync(actual) };
});

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('published merge base across a leader-tip read failure', () => {
  let fixture: GitFixture;
  let handle: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.armed = false;
    fault.failAfterUpdateRef = false;
    fault.leaderUnreadableAfterFailure = false;
    fault.leaderUnreadable = false;
    fault.triggers = 0;
    try {
      await handle?.drainAndStop();
    } catch {
      // The test may already have stopped the service.
    } finally {
      handle = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function isAncestorOfLeader(repoRoot: string, leaderBranch: string, sha: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, `refs/heads/${leaderBranch}`], {
        cwd: repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  function persistedState(repoRoot: string, teamName: string): {
    verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> };
  } {
    return JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'),
      'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
  }

  async function setup(teamName: string): Promise<{
    repoRoot: string;
    base: string;
    config: Parameters<typeof startMergeOrchestrator>[0];
    workerSha: string;
  }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config: Parameters<typeof startMergeOrchestrator>[0] = {
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 1_000,
    };
    handle = await startMergeOrchestrator(config);
    await handle.registerWorker('worker-1', base);
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    return { repoRoot, base, config, workerSha };
  }

  it('does not merge the removed worker history again after an EIO and leader rewind', async () => {
    const teamName = `published-eio-rewind-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, config, workerSha } = await setup(teamName);
    const leaderRef = `refs/heads/${config.leaderBranch}`;

    await handle!.pollOnce();
    expect(fault.triggers).toBe(1);
    expect(git(repoRoot, 'rev-parse', leaderRef)).not.toBe(base);
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, workerSha)).toBe(true);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBe(workerSha);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.['worker-1']).toBeUndefined();

    git(repoRoot, 'update-ref', leaderRef, base);
    await handle!.pollOnce();
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(base);
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, workerSha)).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBe(workerSha);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.['worker-1']).toBeUndefined();

    const newer = await fixture.commitFile('worker-1', 'newer.txt', 'newer result\n');
    await handle!.pollOnce();
    await handle!.drainAndStop();
    handle = await startMergeOrchestrator(config);
    await handle.registerWorker('worker-1', base);
    await handle.pollOnce();
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(base);
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, newer)).toBe(false);
  }, 30_000);

  it.each([
    ['the same owner', false],
    ['a successor', true],
  ])('publishes a commit made right after the failed read: %s', async (_name, restart) => {
    const teamName = `published-eio-newer-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, config, workerSha } = await setup(teamName);
    const statePath = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');

    await handle!.pollOnce();
    expect(fault.triggers).toBe(1);
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, workerSha)).toBe(true);
    if (restart) {
      // A crashed owner leaves the state it saved after the failed read, without a final drain.
      const crashed = readFileSync(statePath, 'utf-8');
      await handle!.drainAndStop();
      writeFileSync(statePath, crashed);
    }
    const newer = await fixture.commitFile('worker-1', 'newer.txt', 'newer result\n');
    if (restart) {
      handle = await startMergeOrchestrator(config);
      await handle.registerWorker('worker-1', base);
    }

    await handle!.pollOnce();
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, newer)).toBe(true);
    expect((await handle!.drainAndStop()).unmerged).toEqual([]);
  }, 30_000);

  it('continues normally on the next poll when the leader is not rewound', async () => {
    const teamName = `published-eio-retry-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, config, workerSha } = await setup(teamName);
    const leaderRef = `refs/heads/${config.leaderBranch}`;

    await handle!.pollOnce();
    expect(fault.triggers).toBe(1);
    const published = git(repoRoot, 'rev-parse', leaderRef);
    expect(published).not.toBe(base);
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, workerSha)).toBe(true);

    await handle!.pollOnce();
    expect(fault.triggers).toBe(1);
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(published);
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, workerSha)).toBe(true);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBe(workerSha);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.['worker-1']).toBeUndefined();
  }, 30_000);

  it('keeps the merged-tip record when the leader cannot be read after the update', async () => {
    const teamName = `published-eio-unknown-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, config, workerSha } = await setup(teamName);
    const leaderRef = `refs/heads/${config.leaderBranch}`;
    fault.failAfterUpdateRef = true;
    fault.leaderUnreadableAfterFailure = true;

    await handle!.pollOnce();
    expect(fault.triggers).toBe(1);
    fault.leaderUnreadable = false;
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, workerSha)).toBe(true);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/')).toContain(workerSha);

    // The leader undoes the merge. Neither this owner nor its successor may bring it back.
    git(repoRoot, 'update-ref', leaderRef, base);
    await handle!.pollOnce();
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(base);
    await handle!.drainAndStop();
    handle = await startMergeOrchestrator(config);
    await handle.registerWorker('worker-1', base);
    await handle.pollOnce();
    expect(git(repoRoot, 'rev-parse', leaderRef)).toBe(base);
  }, 30_000);

  it('treats a moved result as published when the ref already holds the merge commit', async () => {
    const teamName = `published-eio-moved-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, config, workerSha } = await setup(teamName);
    const leaderRef = `refs/heads/${config.leaderBranch}`;
    fault.failAfterUpdateRef = true;

    await handle!.pollOnce();
    expect(fault.triggers).toBe(1);
    expect(git(repoRoot, 'rev-parse', leaderRef)).not.toBe(base);
    expect(isAncestorOfLeader(repoRoot, config.leaderBranch, workerSha)).toBe(true);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBe(workerSha);
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.['worker-1']).toBeUndefined();
  }, 30_000);
});
