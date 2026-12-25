import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { TeamConfig } from '../types.js';
import { ensureWorkerWorktree, getWorktreePath, workerWorktreeBaseCommit } from '../git-worktree.js';
import { startMergeOrchestrator } from '../merge-orchestrator.js';
import { runAutoMergeServiceLoop, type AutoMergeServiceInput } from '../runtime-v2.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=omc', '-c', 'user.email=omc@example.com', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
  }).trim();

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('auto-merge service with real git', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('merges a commit made between the hand-off and the service registration, then ends on the shutdown drain', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-ams-git-'));
    dirs.push(base);
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    writeFileSync(join(repo, '.gitignore'), '.omc/\n.claude/\n');
    writeFileSync(join(repo, 'f'), 'base\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
    git(repo, 'checkout', '-qb', 'lead');

    const team = 'git-team';
    const worker = 'worker-1';
    ensureWorkerWorktree(team, worker, repo, { mode: 'named', baseRef: 'lead' });
    const worktree = getWorktreePath(repo, team, worker);
    const root = join(repo, '.omc', 'state', 'team', team);
    mkdirSync(root, { recursive: true });
    const instanceId = randomUUID();
    const writeConfig = (lifecycle: 'active' | 'shutting_down'): void => {
      const config = {
        name: team,
        task: 'git',
        worker_count: 1,
        max_workers: 20,
        agent_type: 'claude',
        worker_launch_mode: 'interactive',
        created_at: new Date().toISOString(),
        tmux_session: `${team}:0`,
        next_task_id: 1,
        leader_pane_id: null,
        hud_pane_id: null,
        resize_hook_name: null,
        resize_hook_target: null,
        state_revision: lifecycle === 'active' ? 1 : 2,
        instance_id: instanceId,
        worktree_mode: 'named',
        workspace_mode: 'worktree',
        leader_cwd: repo,
        lifecycle_state: lifecycle,
        workers: [{
          name: worker,
          index: 1,
          role: 'claude',
          assigned_tasks: [],
          worker_cli: 'claude',
          worktree_path: worktree,
          worktree_branch: `omc-team/${team}/${worker}`,
          worktree_repo_root: repo,
          launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/true', args: [] },
        }],
        service_descriptor: {
          schema_version: 1,
          service_generation: 1,
          service_attempt_id: 'a1',
          auto_merge_enabled: true,
          workspace_root: repo,
          leader_branch: 'lead',
          cadence_policy: 'worker-auto-commit-v1',
        },
      } as unknown as TeamConfig;
      writeFileSync(join(root, 'config.json'), JSON.stringify(config));
    };
    writeConfig('active');

    // The launcher registers the worker with its base and releases the merge work at the hand-off.
    const launcher = await startMergeOrchestrator({
      teamName: team, repoRoot: repo, leaderBranch: 'lead', cwd: repo, serviceGeneration: 1, serviceAttemptId: 'a1',
    });
    await launcher.registerWorker(worker, workerWorktreeBaseCommit(repo, team, worker));
    await launcher.drainAndStop();

    // The commit of the hand-off window: made after the launcher released the work, before the service registers it.
    writeFileSync(join(worktree, 'w1'), 'x\n');
    git(worktree, 'add', 'w1');
    git(worktree, 'commit', '-qm', 'w1');
    const commit = git(worktree, 'rev-parse', 'HEAD');

    const input: AutoMergeServiceInput = {
      teamName: team, cwd: repo, instanceId, workspaceRoot: repo, serviceGeneration: 1, serviceAttemptId: 'a1',
    };
    const statusPath = join(root, 'auto-merge-service.json');
    const status = (): { state?: string; unmerged?: unknown[] } =>
      JSON.parse(readFileSync(statusPath, 'utf-8')) as { state?: string; unmerged?: unknown[] };
    const service = runAutoMergeServiceLoop(input, { pollIntervalMs: 50 });
    await waitFor(() => status().state === 'ready');

    // The shutdown of another process: the team is shutting down and asks the service to drain.
    writeConfig('shutting_down');
    writeFileSync(statusPath, JSON.stringify({
      pid: process.pid, serviceGeneration: 1, serviceAttemptId: 'a1', state: 'drain_requested', unmerged: [],
    }));
    await service;

    expect(git(repo, 'merge-base', '--is-ancestor', commit, 'lead')).toBe('');
    expect(status()).toMatchObject({ state: 'drained', unmerged: [] });
  });
});
