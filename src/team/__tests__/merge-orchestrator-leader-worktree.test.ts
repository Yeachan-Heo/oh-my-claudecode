// src/team/__tests__/merge-orchestrator-leader-worktree.test.ts
//
// Auto-merge into a leader that holds its branch in its own worktree.
// Uses real git via the git-fixture helper.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';
import { leaderInboxPath } from '../leader-inbox.js';

describe('auto-merge into a leader worktree', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function statusPorcelain(cwd: string): string {
    return execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf-8', stdio: 'pipe' });
  }

  function isAncestorOfLeader(sha: string): boolean {
    return spawnSync('git', ['merge-base', '--is-ancestor', sha, `refs/heads/${fixture.leaderBranch}`], {
      cwd: config.repoRoot,
      stdio: 'pipe',
    }).status === 0;
  }

  function leaderInbox(): string {
    const path = leaderInboxPath(fixture.teamName, config.cwd);
    return existsSync(path) ? readFileSync(path, 'utf-8') : '';
  }

  async function start(): Promise<OrchestratorHandle> {
    active = await startMergeOrchestrator(config);
    return active;
  }

  async function drain(handle: OrchestratorHandle) {
    const result = await handle.drainAndStop();
    active = undefined;
    return result;
  }

  async function setup(keepLeaderBranchCheckedOut: boolean): Promise<void> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({
      workerCount: 1,
      teamName: `leader-wt-${randomUUID()}`,
      keepLeaderBranchCheckedOut,
    });
    const repoRoot = realpathSync(fixture.repoRoot);
    // Runtime state lives under .omc/ in the leader's repo; keep it out of the leader's status.
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    config = {
      teamName: fixture.teamName,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
    };
  }

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture.cleanup();
    }
  });

  it('keeps the merged worker file in the leader worktree and in later leader commits', async () => {
    await setup(true);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(statusPorcelain(config.repoRoot)).toBe('');
    expect(readFileSync(join(config.repoRoot, 'worker.txt'), 'utf-8')).toBe('worker result\n');
    expect(isAncestorOfLeader(workerSha)).toBe(true);

    writeFileSync(join(config.repoRoot, 'leader.txt'), 'leader work\n');
    git(config.repoRoot, 'add', 'leader.txt');
    git(config.repoRoot, 'commit', '-m', 'Leader work');

    expect(git(config.repoRoot, 'show', 'HEAD:worker.txt')).toBe('worker result');
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('refuses a merge that collides with the leader unsaved edit, moves nothing, and reports once', async () => {
    await setup(true);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const leaderBefore = git(config.repoRoot, 'rev-parse', 'HEAD');
    writeFileSync(join(config.repoRoot, 'README.md'), '# leader edit in progress\n');
    await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');

    await handle.pollOnce();
    await handle.pollOnce();

    expect(git(config.repoRoot, 'rev-parse', 'HEAD')).toBe(leaderBefore);
    expect(readFileSync(join(config.repoRoot, 'README.md'), 'utf-8')).toBe('# leader edit in progress\n');
    expect(statusPorcelain(config.repoRoot)).toBe(' M README.md\n');
    expect(leaderInbox().split('## Auto-merge waiting').length - 1).toBe(1);
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }],
    });
  });

  it('applies the merge when the leader unsaved edit does not overlap it', async () => {
    await setup(true);
    writeFileSync(join(config.repoRoot, 'notes.txt'), 'notes\n');
    git(config.repoRoot, 'add', 'notes.txt');
    git(config.repoRoot, 'commit', '-m', 'Add notes');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    writeFileSync(join(config.repoRoot, 'notes.txt'), 'notes, edited\n');

    await handle.pollOnce();

    expect(isAncestorOfLeader(workerSha)).toBe(true);
    expect(readFileSync(join(config.repoRoot, 'worker.txt'), 'utf-8')).toBe('worker result\n');
    expect(readFileSync(join(config.repoRoot, 'notes.txt'), 'utf-8')).toBe('notes, edited\n');
    expect(statusPorcelain(config.repoRoot)).toBe(' M notes.txt\n');
    expect(leaderInbox()).not.toContain('## Auto-merge waiting');
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('moves the leader ref alone when no worktree has the leader branch checked out', async () => {
    await setup(false);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    await handle.pollOnce();

    expect(isAncestorOfLeader(workerSha)).toBe(true);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });
});
