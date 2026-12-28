// Regression: a failed ancestry read while checking the leader reflog must keep the
// retired evidence as inconclusive, not treat the worker as never published.

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  armed: false,
  targetSha: '',
  triggered: false,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const realExecFileSync = actual.execFileSync;
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof realExecFileSync>) => {
      const [command, commandArgs] = args as [string, string[] | undefined];
      if (fault.armed && command === 'git' && commandArgs?.[0] === 'merge-base'
          && commandArgs[1] === '--is-ancestor' && commandArgs.includes(fault.targetSha)) {
        fault.armed = false;
        fault.triggered = true;
        throw Object.assign(new Error('EIO: injected ancestry read failure'), { code: 'EIO' });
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
      const [command, commandArgs] = args as [string, string[] | undefined];
      if (fault.armed && command === 'git' && commandArgs?.[0] === 'merge-base'
          && commandArgs[1] === '--is-ancestor' && commandArgs.includes(fault.targetSha)) {
        fault.armed = false;
        fault.triggered = true;
        throw Object.assign(new Error('EIO: injected ancestry read failure'), { code: 'EIO' });
      }
      return realExecFileSync(...args);
    }) as typeof realExecFileSync,
  };
});

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('retired merge base ancestry read failures are inconclusive', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.armed = false;
    fault.targetSha = '';
    fault.triggered = false;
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

  it('keeps the retired evidence on EIO after publish and does not restore the removed work', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `retired-eio-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    // Publish the worker into the leader branch, then rewind the leader: the reflog proves it.
    git(repoRoot, 'merge', '--no-ff', '-q', '-m', 'merge worker', worker.branch);
    const published = git(repoRoot, 'rev-parse', 'HEAD');
    expect(published).not.toBe(base);
    git(repoRoot, 'reset', '--hard', base);

    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { 'worker-1': workerSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          'worker-1': { baseSha: base, originalSha: workerSha, ontoSha: base, kind: 'merge' },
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
    active = handle;
    await handle.registerWorker('worker-1');

    fault.targetSha = published;
    fault.armed = true;
    await handle.pollOnce();
    expect(fault.triggered).toBe(true);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${fixture.leaderBranch}`)).toBe(base);
    const persisted = JSON.parse(readFileSync(join(stateDir, 'auto-merge-state.json'), 'utf-8')) as {
      verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> };
    };
    expect(persisted.verified?.retiredBases?.['worker-1']).toBeDefined();
    expect(persisted.verified?.bases?.['worker-1']).toBeUndefined();

    await handle.pollOnce();
    expect(git(repoRoot, 'rev-parse', `refs/heads/${fixture.leaderBranch}`)).toBe(base);
    const recovered = JSON.parse(readFileSync(join(stateDir, 'auto-merge-state.json'), 'utf-8')) as {
      verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> };
    };
    expect(recovered.verified?.retiredBases?.['worker-1']).toBeUndefined();
    expect(recovered.verified?.bases?.['worker-1']).toBeUndefined();
  }, 30_000);
});
