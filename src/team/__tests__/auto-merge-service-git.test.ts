import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsFault = vi.hoisted(() => {
  const state = { armed: false, path: '', stackNeedle: '' };
  const withReadFault = async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    const realReadFileSync = actual.readFileSync as (...args: unknown[]) => unknown;
    return {
      ...actual,
      readFileSync: (...args: unknown[]) => {
        if (state.armed && String(args[0]) === state.path && new Error().stack?.includes(state.stackNeedle)) {
          state.armed = false;
          throw Object.assign(new Error('EIO: injected read failure'), { code: 'EIO' });
        }
        return realReadFileSync(...args);
      },
    };
  };
  return { state, withReadFault };
});
vi.mock('fs', fsFault.withReadFault);
vi.mock('node:fs', fsFault.withReadFault);

import type { TeamConfig } from '../types.js';
import { ensureWorkerWorktree, getWorktreePath, workerWorktreeBaseCommit } from '../git-worktree.js';
import { startMergeOrchestrator } from '../merge-orchestrator.js';
import { reconcileCommittedTeamServices, runAutoMergeServiceLoop, type AutoMergeServiceInput } from '../runtime-v2.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { publishOwnerEpoch } from '../team-owner-epoch.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

function isOnLeader(repo: string, sha: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, 'lead'], { cwd: repo, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A repo on branch `lead` with one named worker worktree that started from the first commit. */
function createTeamRepo(base: string, team: string, worker: string): { repo: string; worktree: string; root: string } {
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  // The merge in this repo needs an identity, as in a user's checkout.
  git(repo, 'config', 'user.name', 'omc');
  git(repo, 'config', 'user.email', 'omc@example.com');
  writeFileSync(join(repo, '.gitignore'), '.omc/\n.claude/\n');
  writeFileSync(join(repo, 'f'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'checkout', '-qb', 'lead');
  ensureWorkerWorktree(team, worker, repo, { mode: 'named', baseRef: 'lead' });
  const root = join(repo, '.omc', 'state', 'team', team);
  mkdirSync(root, { recursive: true });
  return { repo, worktree: getWorktreePath(repo, team, worker), root };
}

describe('auto-merge service with real git', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('merges a commit made between the hand-off and the service registration, then ends on the shutdown drain', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-ams-git-'));
    dirs.push(base);
    const team = 'git-team';
    const worker = 'worker-1';
    const { repo, worktree, root } = createTeamRepo(base, team, worker);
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
    await launcher.drainAndStop({ handOff: true });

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

    expect(isOnLeader(repo, commit)).toBe(true);
    expect(status()).toMatchObject({ state: 'drained', unmerged: [] });
  });

  it('keeps polling the merge after a transient ownership read failure', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-ams-owner-read-'));
    dirs.push(base);
    const team = 'owner-read-team';
    const worker = 'worker-1';
    const { repo, worktree, root } = createTeamRepo(base, team, worker);
    const instanceId = randomUUID();
    const owner = publishOwnerEpoch(repo, team, 1);
    const configPath = join(root, 'config.json');
    const teamConfig = {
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
      state_revision: 1,
      instance_id: instanceId,
      runtime_owner_epoch: owner,
      worktree_mode: 'named',
      workspace_mode: 'worktree',
      leader_cwd: repo,
      lifecycle_state: 'active',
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
    writeFileSync(configPath, JSON.stringify(teamConfig));
    try {
      await expect(reconcileCommittedTeamServices(teamConfig, repo)).resolves.toBe('synced');

      // A torn config read for one poll tick must not permanently stop the merge timer.
      writeFileSync(configPath, '{"name":');
      await new Promise((resolve) => setTimeout(resolve, 1300));
      writeFileSync(configPath, JSON.stringify(teamConfig));

      // A torn owner-fence read is also inconclusive, not lost ownership.
      const epochPath = absPath(repo, TeamPaths.ownerEpoch(team, 1));
      const epochBytes = readFileSync(epochPath, 'utf-8');
      writeFileSync(epochPath, '{');
      await new Promise((resolve) => setTimeout(resolve, 1300));
      writeFileSync(epochPath, epochBytes);

      // Commit while the timer is running; only the poll timer can merge it now.
      writeFileSync(join(worktree, 'recovered.txt'), 'worker output\n');
      git(worktree, 'add', 'recovered.txt');
      git(worktree, 'commit', '-qm', 'recovered');
      const commit = git(worktree, 'rev-parse', 'HEAD');
      await waitFor(() => isOnLeader(repo, commit), 8000);
      expect(isOnLeader(repo, commit)).toBe(true);
    } finally {
      await reconcileCommittedTeamServices({
        ...teamConfig,
        service_descriptor: { ...teamConfig.service_descriptor!, auto_merge_enabled: false, cadence_policy: 'disabled' },
      }, repo).catch(() => undefined);
    }
  });

  it('retains and retries a stale worker removal after one injected ownership read error', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-ams-unregister-fault-'));
    dirs.push(base);
    const team = 'unregister-fault-team';
    const kept = 'worker-1';
    const removed = 'worker-2';
    const { repo } = createTeamRepo(base, team, kept);
    ensureWorkerWorktree(team, removed, repo, { mode: 'named', baseRef: 'lead' });
    const keptWorktree = getWorktreePath(repo, team, kept);
    const removedWorktree = getWorktreePath(repo, team, removed);
    const instanceId = randomUUID();
    const owner = publishOwnerEpoch(repo, team, 1);
    const workerConfig = (name: string, worktree: string, index: number) => ({
      name,
      index,
      role: 'claude',
      assigned_tasks: [],
      worker_cli: 'claude',
      worktree_path: worktree,
      worktree_branch: `omc-team/${team}/${name}`,
      worktree_repo_root: repo,
      launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/true', args: [] },
    });
    const baseConfig = {
      name: team,
      task: 'git',
      worker_count: 2,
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
      state_revision: 1,
      instance_id: instanceId,
      runtime_owner_epoch: owner,
      worktree_mode: 'named',
      workspace_mode: 'worktree',
      leader_cwd: repo,
      lifecycle_state: 'active',
      workers: [workerConfig(kept, keptWorktree, 1), workerConfig(removed, removedWorktree, 2)],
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
    const configPath = absPath(repo, TeamPaths.config(team));
    writeFileSync(configPath, JSON.stringify(baseConfig));
    const scaled = {
      ...baseConfig,
      state_revision: 2,
      worker_count: 1,
      workers: [workerConfig(kept, keptWorktree, 1)],
    } as unknown as TeamConfig;
    try {
      await expect(reconcileCommittedTeamServices(baseConfig, repo)).resolves.toBe('synced');

      writeFileSync(configPath, JSON.stringify(scaled));
      fsFault.state.armed = true;
      fsFault.state.path = configPath;
      fsFault.state.stackNeedle = 'unregisterWorker';
      await expect(reconcileCommittedTeamServices(scaled, repo)).resolves.toBe('repair_required');
      expect(fsFault.state.armed).toBe(false);

      // Ownership is readable again: reconciliation retries the retained removal.
      await expect(reconcileCommittedTeamServices(scaled, repo)).resolves.toBe('synced');

      writeFileSync(join(removedWorktree, 'removed.txt'), 'late commit\n');
      git(removedWorktree, 'add', 'removed.txt');
      git(removedWorktree, 'commit', '-qm', 'late commit from removed worker');
      const lateCommit = git(removedWorktree, 'rev-parse', 'HEAD');
      await new Promise((resolve) => setTimeout(resolve, 1300));
      expect(isOnLeader(repo, lateCommit)).toBe(false);

      // Disabling the service must also retry when the drain cannot verify ownership.
      fsFault.state.armed = true;
      fsFault.state.path = configPath;
      fsFault.state.stackNeedle = 'drainAndStop';
      const disabled = {
        ...scaled,
        service_descriptor: { ...scaled.service_descriptor!, auto_merge_enabled: false, cadence_policy: 'disabled' as const },
      };
      await expect(reconcileCommittedTeamServices(disabled, repo)).resolves.toBe('repair_required');
      expect(fsFault.state.armed).toBe(false);
      await expect(reconcileCommittedTeamServices(disabled, repo)).resolves.toBe('synced');
    } finally {
      fsFault.state.armed = false;
      await reconcileCommittedTeamServices({
        ...scaled,
        service_descriptor: { ...scaled.service_descriptor!, auto_merge_enabled: false, cadence_policy: 'disabled' as const },
      }, repo).catch(() => undefined);
    }
  });

  it('merges the commits after a rebase aborted across the registration', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-ams-abort-'));
    dirs.push(base);
    const team = 'abort-team';
    const worker = 'worker-1';
    const { repo, worktree } = createTeamRepo(base, team, worker);
    writeFileSync(join(repo, 'f'), 'leader\n');
    git(repo, 'commit', '-qam', 'leader');
    writeFileSync(join(worktree, 'f'), 'worker\n');
    git(worktree, 'commit', '-qam', 'worker');
    expect(() => git(worktree, 'rebase', 'lead')).toThrow();

    const handle = await startMergeOrchestrator({ teamName: team, repoRoot: repo, leaderBranch: 'lead', cwd: repo });
    await handle.registerWorker(worker, workerWorktreeBaseCommit(repo, team, worker));

    // The worker aborts the rebase, merges the leader, resolves the conflict, and makes one more commit.
    git(worktree, 'rebase', '--abort');
    expect(() => git(worktree, 'merge', '--no-edit', 'lead')).toThrow();
    writeFileSync(join(worktree, 'f'), 'resolved\n');
    git(worktree, 'add', 'f');
    git(worktree, 'commit', '-qm', 'resolve');
    const resolved = git(worktree, 'rev-parse', 'HEAD');
    writeFileSync(join(worktree, 'later.txt'), 'later\n');
    git(worktree, 'add', 'later.txt');
    git(worktree, 'commit', '-qm', 'later');
    const later = git(worktree, 'rev-parse', 'HEAD');

    await handle.pollOnce();
    await handle.pollOnce();
    expect(isOnLeader(repo, resolved)).toBe(true);
    expect(isOnLeader(repo, later)).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });

  it('restores the peer verified base after it aborts a conflicting fan-out rebase', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-ams-fanout-abort-'));
    dirs.push(base);
    const team = 'fanout-abort-team';
    const { repo, worktree: worker1Worktree } = createTeamRepo(base, team, 'worker-1');
    ensureWorkerWorktree(team, 'worker-2', repo, { mode: 'named', baseRef: 'lead' });
    const worker2Worktree = getWorktreePath(repo, team, 'worker-2');
    writeFileSync(join(worker1Worktree, 'conflict.txt'), 'worker-1\n');
    git(worker1Worktree, 'add', 'conflict.txt');
    git(worker1Worktree, 'commit', '-qm', 'worker-1 conflict');
    writeFileSync(join(worker2Worktree, 'conflict.txt'), 'worker-2\n');
    git(worker2Worktree, 'add', 'conflict.txt');
    git(worker2Worktree, 'commit', '-qm', 'worker-2 conflict');

    // Only the polls below run: a timer tick between them would delay the retry after the conflict.
    const handle = await startMergeOrchestrator({
      teamName: team, repoRoot: repo, leaderBranch: 'lead', cwd: repo, pollIntervalMs: 60_000,
    });
    try {
      await handle.registerWorker('worker-1', workerWorktreeBaseCommit(repo, team, 'worker-1'));
      await handle.registerWorker('worker-2', workerWorktreeBaseCommit(repo, team, 'worker-2'));
      // worker-1 merges and fans out a rebase of worker-2 onto lead, which stops on a conflict.
      await handle.pollOnce();
      expect(() => git(worker2Worktree, 'rebase', '--abort')).not.toThrow();
      // The next poll observes the original tip and must restore the retired base.
      await handle.pollOnce();

      // The worker merges the leader, resolves the conflict, and makes a follow-up commit.
      expect(() => git(worker2Worktree, 'merge', '--no-edit', 'lead')).toThrow();
      writeFileSync(join(worker2Worktree, 'conflict.txt'), 'resolved\n');
      git(worker2Worktree, 'add', 'conflict.txt');
      git(worker2Worktree, 'commit', '-qm', 'resolve');
      const resolved = git(worker2Worktree, 'rev-parse', 'HEAD');
      writeFileSync(join(worker2Worktree, 'later.txt'), 'later\n');
      git(worker2Worktree, 'add', 'later.txt');
      git(worker2Worktree, 'commit', '-qm', 'later');
      const later = git(worker2Worktree, 'rev-parse', 'HEAD');

      await handle.pollOnce();
      await handle.pollOnce();
      expect(isOnLeader(repo, resolved)).toBe(true);
      expect(isOnLeader(repo, later)).toBe(true);
    } finally {
      await handle.drainAndStop();
    }
  });

  it('adopts a rebase paused across the registration, so its resolution and the commit after it merge', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-ams-rebase-'));
    dirs.push(base);
    const team = 'rebase-team';
    const worker = 'worker-1';
    const { repo, worktree } = createTeamRepo(base, team, worker);
    // The leader and the worker both change f; the worker's rebase onto the leader stops on the conflict.
    writeFileSync(join(repo, 'f'), 'leader\n');
    git(repo, 'commit', '-qam', 'leader');
    writeFileSync(join(worktree, 'f'), 'worker\n');
    git(worktree, 'commit', '-qam', 'worker');
    expect(() => git(worktree, 'rebase', 'lead')).toThrow();

    const handle = await startMergeOrchestrator({ teamName: team, repoRoot: repo, leaderBranch: 'lead', cwd: repo });
    // The hand-off registers the worker while its rebase is paused.
    await handle.registerWorker(worker, workerWorktreeBaseCommit(repo, team, worker));

    // The worker resolves the conflict, continues the rebase, and makes one more commit.
    writeFileSync(join(worktree, 'f'), 'resolved\n');
    git(worktree, 'add', 'f');
    execFileSync('git', ['rebase', '--continue'], {
      cwd: worktree, stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
    });
    writeFileSync(join(worktree, 'later.txt'), 'later\n');
    git(worktree, 'add', 'later.txt');
    git(worktree, 'commit', '-qm', 'later');
    const later = git(worktree, 'rev-parse', 'HEAD');

    await handle.pollOnce();
    await handle.pollOnce();
    expect(isOnLeader(repo, later)).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });
});
