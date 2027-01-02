// Regression tests for a leader commit/rewind during the auto-merge scratch merge.
// Real git via the ephemeral git fixture.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';

describe('auto-merge base after a leader move during the scratch merge', () => {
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

  function persistedState(repoRoot: string, teamName: string): {
    verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> };
  } {
    return JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'),
      'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
  }

  async function setup(teamName: string, options: { reflogsOff?: boolean } = {}): Promise<{
    repoRoot: string;
    base: string;
    instanceId: string;
    config: OrchestratorConfig;
    workerSha: string;
  }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    if (options.reflogsOff) {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    }
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const instanceId = randomUUID();
    const config: OrchestratorConfig = {
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 1_000,
    };
    const handle = await startMergeOrchestrator(config);
    handles.push(handle);
    await handle.registerWorker('worker-1', base);
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    return { repoRoot, base, instanceId, config, workerSha };
  }

  function installPostCheckout(repoRoot: string, script: string): void {
    const hooks = join(repoRoot, 'fixture-hooks');
    mkdirSync(hooks, { recursive: true });
    git(repoRoot, 'config', 'core.hooksPath', hooks);
    writeFileSync(join(hooks, 'post-checkout'), ['#!/bin/sh', script, 'exit 0', ''].join('\n'), { mode: 0o755 });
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

  it('restores the base after a leader commit lands during the scratch merge and merges on a later poll', async () => {
    const teamName = `merge-forward-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, workerSha } = await setup(teamName);
    const marker = join(repoRoot, 'fixture-hooks', 'post-checkout.done');
    installPostCheckout(repoRoot, [
      `if test ! -f '${marker}'; then`,
      `  touch '${marker}'`,
      '  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `  cd '${repoRoot}'`,
      "  printf 'leader forward\\n' > leader-forward.txt",
      '  git add -- leader-forward.txt',
      "  git commit -q -m 'leader forward during merge'",
      'fi',
    ].join('\n'));

    await handles[0].pollOnce();
    const forwardLeader = git(repoRoot, 'rev-parse', 'HEAD');
    expect(forwardLeader).not.toBe(base);
    expect(isAncestor(repoRoot, base, forwardLeader)).toBe(true);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(false);

    await handles[0].pollOnce();
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(true);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBe(workerSha);
  }, 30_000);

  it('recovers a forward leader commit base after a restart', async () => {
    const teamName = `merge-forward-restart-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, instanceId, config, workerSha } = await setup(teamName);
    const marker = join(repoRoot, 'fixture-hooks', 'post-checkout.done');
    installPostCheckout(repoRoot, [
      `if test ! -f '${marker}'; then`,
      `  touch '${marker}'`,
      '  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `  cd '${repoRoot}'`,
      "  printf 'leader forward\\n' > leader-forward.txt",
      '  git add -- leader-forward.txt',
      "  git commit -q -m 'leader forward during merge'",
      'fi',
    ].join('\n'));

    await handles[0].pollOnce();
    expect(git(repoRoot, 'rev-parse', 'HEAD')).not.toBe(base);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(false);

    const restarted = await startMergeOrchestrator({ ...config, instanceId });
    handles.push(restarted);
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(true);
  }, 30_000);

  it('keeps the restored base for a forward leader move during the scratch merge with reflogs off', async () => {
    const teamName = `merge-forward-noreflog-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, workerSha } = await setup(teamName, { reflogsOff: true });
    const marker = join(repoRoot, 'fixture-hooks', 'post-checkout.done');
    installPostCheckout(repoRoot, [
      `if test ! -f '${marker}'; then`,
      `  touch '${marker}'`,
      '  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `  cd '${repoRoot}'`,
      "  printf 'leader forward\\n' > leader-forward.txt",
      '  git add -- leader-forward.txt',
      "  git commit -q -m 'leader forward during merge'",
      'fi',
    ].join('\n'));

    await handles[0].pollOnce();
    const forwardLeader = git(repoRoot, 'rev-parse', 'HEAD');
    expect(forwardLeader).not.toBe(base);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBe(base);

    await handles[0].pollOnce();
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(true);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBe(workerSha);
  }, 30_000);

  it('does not republish a worker after restart with reflogs off following a publish and reset', async () => {
    const teamName = `merge-published-noreflog-${randomUUID().slice(0, 12)}`;
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const onto = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0];
    const workerSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
    git(repoRoot, 'merge', '--no-ff', '-q', '-m', 'publish worker', workerSha);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(true);
    git(repoRoot, 'reset', '--hard', onto);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(false);

    const instanceId = randomUUID();
    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: workerSha },
      verified: {
        instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: { baseSha: base, originalSha: workerSha, ontoSha: onto, kind: 'merge' },
        },
      },
    }));
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    expect(git(repoRoot, 'reflog', 'show', '--format=%H', `refs/heads/${fixture.leaderBranch}`)).toBe('');

    const handle = await startMergeOrchestrator({
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 1_000,
    });
    handles.push(handle);
    await handle.registerWorker(worker.name);
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(onto);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(false);
  }, 30_000);

  it('keeps the worker base unknown after the leader rewinds during the scratch merge', async () => {
    const teamName = `merge-rewind-${randomUUID().slice(0, 12)}`;
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const initial = fixture.getBranchSha(fixture.leaderBranch);
    // Move the leader forward once; the worker branches from that commit.
    writeFileSync(join(repoRoot, 'leader-before.txt'), 'before\n');
    git(repoRoot, 'add', 'leader-before.txt');
    git(repoRoot, 'commit', '-qm', 'leader before worker');
    const leaderBefore = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0];
    git(worker.worktreePath, 'reset', '--hard', leaderBefore);
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 1_000,
    });
    handles.push(handle);
    await handle.registerWorker('worker-1', leaderBefore);
    const workerSha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    const marker = join(repoRoot, 'fixture-hooks', 'post-checkout.done');
    installPostCheckout(repoRoot, [
      `if test ! -f '${marker}'; then`,
      `  touch '${marker}'`,
      '  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `  cd '${repoRoot}'`,
      `  git reset --hard '${initial}'`,
      'fi',
    ].join('\n'));

    await handle.pollOnce();
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(initial);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.bases?.['worker-1']).toBeUndefined();
    expect(persistedState(repoRoot, teamName).verified?.retiredBases?.['worker-1']).toBeUndefined();

    await handle.pollOnce();
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(initial);
    expect(isAncestorOfLeader(repoRoot, fixture.leaderBranch, workerSha)).toBe(false);
  }, 30_000);
});
