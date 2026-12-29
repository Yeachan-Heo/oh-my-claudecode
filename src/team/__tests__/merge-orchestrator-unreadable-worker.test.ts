import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ path: '', hits: 0 }));

async function withLstatFault(importOriginal: () => Promise<Record<string, unknown>>) {
  const actual = await importOriginal();
  const realLstatSync = actual.lstatSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    lstatSync: (...args: unknown[]) => {
      if (fault.path && String(args[0]) === fault.path) {
        fault.hits += 1;
        throw Object.assign(new Error('EIO: injected lstat failure'), { code: 'EIO' });
      }
      return realLstatSync(...args);
    },
  };
}

vi.mock('node:fs', withLstatFault);
vi.mock('fs', withLstatFault);

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a worker whose worktree metadata cannot be read', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.path = '';
    fault.hits = 0;
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  it.each(['.hook-paused', '.git'])('does not keep other workers from merging, and merges once %s is readable', async (name) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `unreadable-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName });
    const { repoRoot, leaderBranch } = fixture;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe' }).trim();
    const onLeader = (sha: string) => git('rev-list', `refs/heads/${leaderBranch}`).split('\n').includes(sha);
    appendFileSync(join(repoRoot, git('rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await startMergeOrchestrator({
      teamName, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    });
    active = handle;
    const [unreadable, healthy] = fixture.workers;
    await handle.registerWorker(unreadable!.name, base);
    await handle.registerWorker(healthy!.name, base);
    const blocked = await fixture.commitFile(unreadable!.name, 'blocked.txt', 'blocked\n');
    const merged = await fixture.commitFile(healthy!.name, 'healthy.txt', 'healthy\n');

    fault.path = join(unreadable!.worktreePath, name);
    await handle.pollOnce();
    await handle.pollOnce();
    expect(fault.hits).toBeGreaterThan(0);
    expect(onLeader(merged)).toBe(true);
    expect(onLeader(blocked)).toBe(false);

    fault.path = '';
    await handle.pollOnce();
    expect(onLeader(blocked)).toBe(true);
  }, 30_000);
});
