// Regression: one failed leader read while a finished rebase is checked must not lose the worker's base.

import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ ref: '', failAt: 0, reads: 0 }));

async function withLeaderReadFault(importOriginal: () => Promise<unknown>) {
  const actual = await importOriginal() as typeof import('node:child_process');
  const realExecFileSync = actual.execFileSync;
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof realExecFileSync>) => {
      const [command, commandArgs] = args as [string, string[] | undefined];
      if (fault.ref && command === 'git' && commandArgs?.[0] === 'rev-parse' && commandArgs[1] === fault.ref) {
        fault.reads += 1;
        if (fault.reads === fault.failAt) {
          throw Object.assign(new Error('EIO: injected leader read failure'), { code: 'EIO' });
        }
      }
      return realExecFileSync(...args);
    }) as typeof realExecFileSync,
  };
}
vi.mock('node:child_process', withLeaderReadFault);
vi.mock('child_process', withLeaderReadFault);

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a finished rebase keeps its base through a failed leader read', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.ref = '';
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

  it.each(
    ['fan-out', 'worker'].flatMap(starter => [1, 2, 3, 4].map(failAt => [starter, failAt] as const)),
  )('merges after a rebase started by the %s when leader read %i fails', async (starter, failAt) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `rebase-eio-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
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
    const [peer, worker] = fixture.workers;
    if (starter === 'fan-out') {
      await handle.registerWorker(peer.name, base);
      await handle.registerWorker(worker.name, base);
      await fixture.commitFile(peer.name, 'shared.txt', 'peer\n');
      await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
      await handle.pollOnce();
    } else {
      await handle.registerWorker(worker.name, base);
      await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
      writeFileSync(join(repoRoot, 'shared.txt'), 'leader\n');
      git(repoRoot, 'add', 'shared.txt');
      git(repoRoot, 'commit', '-q', '-m', 'leader work');
      expect(() => git(worker.worktreePath, 'rebase', fixture.leaderBranch)).toThrow();
      await handle.pollOnce();
    }
    expect(git(worker.worktreePath, 'status')).toContain('rebase in progress');
    writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
    git(worker.worktreePath, 'add', 'shared.txt');
    git(worker.worktreePath, 'rebase', '--continue');
    const resolved = fixture.getBranchSha(worker.branch);

    Object.assign(fault, { ref: `refs/heads/${fixture.leaderBranch}`, failAt, reads: 0 });
    await handle.pollOnce();
    expect(fault.reads).toBeGreaterThanOrEqual(failAt);
    fault.ref = '';
    for (let poll = 0; poll < 5; poll += 1) await handle.pollOnce();

    expect(() => git(repoRoot, 'merge-base', '--is-ancestor', resolved, fixture.leaderBranch)).not.toThrow();
  }, 30_000);
});
