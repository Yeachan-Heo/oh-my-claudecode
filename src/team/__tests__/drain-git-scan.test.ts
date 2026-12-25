import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { pidScanRange } from '../drain-git.js';

describe('Team drain PID window', () => {
  it('covers the PIDs allocated since the command started', () => {
    expect(pidScanRange(100, 100)).toEqual(['100']);
    expect(pidScanRange(100, 103)).toEqual(['100', '101', '102', '103']);
  });

  it('requires a full scan when the PID counter wrapped or is unreadable', () => {
    expect(pidScanRange(100, 99)).toBeUndefined();
    expect(pidScanRange(100, undefined)).toBeUndefined();
    expect(pidScanRange(0, 5)).toBeUndefined();
  });

  it('requires a full scan when the window exceeds the limit', () => {
    expect(pidScanRange(100, 100 + 4096)).toHaveLength(4097);
    expect(pidScanRange(100, 100 + 4097)).toBeUndefined();
  });
});

describe('Team drain Git helper PID window', () => {
  const { setup, cleanup, start, drain, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it.skipIf(process.platform !== 'linux')('still waits for a detached hook child that outlives its process group', async () => {
    const { repoRoot } = config;
    const flag = join(git(repoRoot, 'rev-parse', '--absolute-git-dir'), 'detached-flag');
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    // setsid moves the child into a new session, so only the reservation marker finds it.
    installGitHook('commit-msg', `(setsid sh -c 'sleep 2; touch "$1"' sh "${flag}" </dev/null >/dev/null 2>&1 &)`);
    expect((await drain(handle)).unmerged).toEqual([]);
    expect(existsSync(flag)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('aborts a merge left by a timed-out drain when the merger is reused', async () => {
    config.drainTimeoutMs = 1000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    installGitHook('commit-msg', 'sleep 5');
    const first = await drain(handle);
    expect(first.unmerged.map(u => u.reason)).toEqual(['drain-timeout']);
    const merger = handle.getState().mergerWorktreePath;
    if (!merger) throw new Error('merger worktree was not created');
    const mergerGit = git(merger, 'rev-parse', '--absolute-git-dir');
    expect(existsSync(join(mergerGit, 'MERGE_HEAD'))).toBe(true);

    installGitHook('commit-msg', 'true');
    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await drain(restarted);
    expect(existsSync(join(mergerGit, 'MERGE_HEAD'))).toBe(false);
  });
});
