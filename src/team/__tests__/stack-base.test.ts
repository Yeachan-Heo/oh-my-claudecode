import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanupTeamWorktrees,
  ensureWorkerWorktree,
  checkWorkerWorktreeRemovalSafety,
  composeRootAgents,
  installWorktreeRootAgents,
} from '../git-worktree.js';
import type { EnsureWorkerWorktreeResult } from '../git-worktree.js';
import { teamStateRoot } from '../state-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import {
  teamClaimTask,
  teamCreateTask,
  teamReadTask,
  teamReleaseTaskClaim,
  teamTransitionTaskStatus,
  teamUpdateTask,
} from '../team-ops.js';

const teamName = 'stack-base-team';

// Set by the race test: the auto-commit runs for real, then reports the failure a poller commit between git's diff and commit causes.
const commitRace = vi.hoisted(() => ({ active: false, stageThenLock: false }));
vi.mock('../git-worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git-worktree.js')>();
  return {
    ...actual,
    autoCommitWorkerWorktree: (...args: Parameters<typeof actual.autoCommitWorkerWorktree>) => {
      if (commitRace.stageThenLock) {
        // The first attempt stages the work, then git's unstage fails on an index lock another process holds. The worker writes
        // a new .claude file while that attempt fails: the retry must commit it as well.
        commitRace.stageThenLock = false;
        execFileSync('git', ['add', '-A', '--', '.'], { cwd: args[0], stdio: 'pipe' });
        mkdirSync(join(args[0], '.claude'), { recursive: true });
        writeFileSync(join(args[0], '.claude', 'late.json'), '{}\n');
        return 'fatal: Unable to create index.lock: File exists.';
      }
      const error = actual.autoCommitWorkerWorktree(...args);
      return commitRace.active && error === undefined ? 'nothing to commit, working tree clean' : error;
    },
  };
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

function commitFile(cwd: string, name: string, content: string, message: string): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, ['add', name]);
  git(cwd, ['commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function enableAutoMerge(repo: string): void {
  const file = join(teamStateRoot(repo, teamName), 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.service_descriptor = {
    schema_version: 1,
    service_generation: 1,
    service_attempt_id: 'stack-base-test',
    auto_merge_enabled: true,
    workspace_root: repo,
    leader_branch: 'main',
    cadence_policy: 'worker-auto-commit-v1',
  };
  writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
}

function writeTeamConfig(repo: string, worktreeMode: 'named' | 'detached', stackBase = process.env.OMC_TEAM_STACK_BASE === '1'): void {
  const root = teamStateRoot(repo, teamName);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    // The leader stores its switch at team start: a team started with the switch carries it for every later process.
    ...(stackBase ? { stack_base: true } : {}),
    name: teamName,
    task: 'stack base',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
      { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
    ],
    created_at: '2026-12-18T00:00:00.000Z',
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
    worktree_mode: worktreeMode,
  }, null, 2), 'utf8');
}

describe('stack base (OMC_TEAM_STACK_BASE)', () => {
  let repo: string;
  const previousSwitch = process.env.OMC_TEAM_STACK_BASE;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'stack-base-'));
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@test.com']);
    git(repo, ['config', 'user.name', 'Test']);
    commitFile(repo, 'README.md', '# Test\n', 'Initial commit');
    process.env.OMC_TEAM_STACK_BASE = '1';
  });

  afterEach(() => {
    try {
      cleanupTeamWorktrees(teamName, repo);
    } catch { /* ignore */ }
    if (previousSwitch === undefined) delete process.env.OMC_TEAM_STACK_BASE;
    else process.env.OMC_TEAM_STACK_BASE = previousSwitch;
    rmSync(repo, { recursive: true, force: true });
  });

  describe('task base_task_id at creation', () => {
    it('rejects base_task_id while the switch is off', async () => {
      delete process.env.OMC_TEAM_STACK_BASE;
      writeTeamConfig(repo, 'named');
      await teamCreateTask(teamName, { subject: 'one', description: 'first', status: 'pending' }, repo);
      await expect(teamCreateTask(teamName, {
        subject: 'two', description: 'second', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo)).rejects.toThrow(/stack_base_disabled/);
    });

    it('rejects base_task_id in a team started without the switch, though the creating process carries it', async () => {
      writeTeamConfig(repo, 'named', false);
      await teamCreateTask(teamName, { subject: 'one', description: 'first', status: 'pending' }, repo);
      await expect(teamCreateTask(teamName, {
        subject: 'two', description: 'second', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo)).rejects.toThrow(/stack_base_disabled/);
    });

    it('accepts base_task_id in a team started with the switch, though the creating process lacks it', async () => {
      writeTeamConfig(repo, 'named', true);
      delete process.env.OMC_TEAM_STACK_BASE;
      await teamCreateTask(teamName, { subject: 'one', description: 'first', status: 'pending' }, repo);
      const created = await teamCreateTask(teamName, {
        subject: 'two', description: 'second', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      expect(created).toMatchObject({ depends_on: ['1'], base_task_id: '1' });
    });

    it('rejects base_task_id that is not in depends_on', async () => {
      writeTeamConfig(repo, 'named');
      await teamCreateTask(teamName, { subject: 'one', description: 'first', status: 'pending' }, repo);
      await expect(teamCreateTask(teamName, {
        subject: 'two', description: 'second', status: 'pending', base_task_id: '1',
      }, repo)).rejects.toThrow(/stack_base_not_dependency/);
    });

    it('rejects base_task_id outside named worktree mode', async () => {
      writeTeamConfig(repo, 'detached');
      await teamCreateTask(teamName, { subject: 'one', description: 'first', status: 'pending' }, repo);
      await expect(teamCreateTask(teamName, {
        subject: 'two', description: 'second', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo)).rejects.toThrow(/stack_base_requires_named_mode/);
    });

    it('accepts base_task_id listed in depends_on in named mode', async () => {
      writeTeamConfig(repo, 'named');
      await teamCreateTask(teamName, { subject: 'one', description: 'first', status: 'pending' }, repo);
      const created = await teamCreateTask(teamName, {
        subject: 'two', description: 'second', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      expect(created).toMatchObject({ depends_on: ['1'], base_task_id: '1' });
    });
  });

  describe('claim advances the dependent worktree to the base commit', () => {
    it('checks out the base worker commit when the dependent task is claimed', async () => {
      const { dependent, baseCommit } = await completedBaseWithDependent();
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });

    it('withdraws the claim when the dependent worktree has uncommitted changes', async () => {
      const { dependent } = await completedBaseWithDependent();
      const headBefore = git(dependent.path, ['rev-parse', 'HEAD']);
      writeFileSync(join(dependent.path, 'scratch.txt'), 'uncommitted\n');
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({
        ok: false,
        error: 'stack_base_unavailable',
        reason: expect.stringMatching(/uncommitted changes/),
      });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(headBefore);
      await expect(teamReadTask(teamName, '2', repo)).resolves.toMatchObject({ status: 'pending' });
    });

    it('claims a dependent worktree whose only change is the managed root AGENTS.md overlay', async () => {
      const { dependent, baseCommit } = await completedBaseWithDependent();
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      expect(git(dependent.path, ['status', '--porcelain'])).toContain('AGENTS.md');
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });

    it('keeps a reclaimed dependent worktree whose HEAD already holds the base and its own commit', async () => {
      const { dependent } = await completedBaseWithDependent();
      const first = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(first).toMatchObject({ ok: true });
      commitFile(dependent.path, 'own.txt', 'own\n', 'Dependent work');
      const ownHead = git(dependent.path, ['rev-parse', 'HEAD']);
      const claim = first.ok ? first.claimToken : '';
      await teamReleaseTaskClaim(teamName, '2', claim, 'worker-2', repo);
      const reclaimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(reclaimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(ownHead);
    });

    it('withdraws the claim when the dependent worktree and the base have diverged', async () => {
      const { dependent } = await completedBaseWithDependent();
      commitFile(dependent.path, 'own.txt', 'own\n', 'Dependent work');
      const headBefore = git(dependent.path, ['rev-parse', 'HEAD']);
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: false, error: 'stack_base_unavailable' });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(headBefore);
    });

    it('claims a stacked task when the claim process does not carry OMC_TEAM_STACK_BASE', async () => {
      // Worker panes never see the leader's switch: creation is the only gate, the claim must not read the env.
      const { dependent, baseCommit } = await completedBaseWithDependent();
      delete process.env.OMC_TEAM_STACK_BASE;
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });

    it('withdraws the claim when the base task completed without a worker worktree', async () => {
      writeTeamConfig(repo, 'named');
      ensureWorkerWorktree(teamName, 'worker-2', repo, { mode: 'named', requireCleanLeader: false });
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      await teamCreateTask(teamName, {
        subject: 'dependent', description: 'layer two', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({
        ok: false,
        error: 'stack_base_unavailable',
        reason: expect.stringMatching(/has no completion commit/),
      });
    });
  });

  async function completedBaseWithDependent(
    workBeforeCompletion: (base: EnsureWorkerWorktreeResult) => string = (base) => commitFile(base.path, 'base.txt', 'base\n', 'Base work'),
    options: { autoMerge?: boolean } = {},
  ): Promise<{
    base: EnsureWorkerWorktreeResult;
    dependent: EnsureWorkerWorktreeResult;
    baseCommit: string;
  }> {
    writeTeamConfig(repo, 'named');
    if (options.autoMerge) enableAutoMerge(repo);
    const base = ensureWorkerWorktree(teamName, 'worker-1', repo, {
      mode: 'named',
      requireCleanLeader: false,
    })!;
    const dependent = ensureWorkerWorktree(teamName, 'worker-2', repo, {
      mode: 'named',
      requireCleanLeader: false,
    })!;
    await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
    const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
    if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
    const baseCommit = workBeforeCompletion(base);
    await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
    await teamCreateTask(teamName, {
      subject: 'dependent', description: 'layer two', status: 'pending', depends_on: ['1'], base_task_id: '1',
    }, repo);
    return { base, dependent, baseCommit };
  }

  describe('claim starts from the base worker live HEAD', () => {
    it('starts a stacked task from the commit of a branch the base worker created before completing', async () => {
      const { dependent, baseCommit } = await completedBaseWithDependent((base) => {
        git(base.path, ['checkout', '-q', '-b', 'feat/moved-on']);
        return commitFile(base.path, 'later.txt', 'later\n', 'Base work on a new branch');
      });
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });

    it('starts a stacked task from the base commit when the base worker HEAD was detached before completing', async () => {
      const { dependent, baseCommit } = await completedBaseWithDependent((base) => {
        git(base.path, ['checkout', '-q', '--detach']);
        return commitFile(base.path, 'later.txt', 'later\n', 'Base work detached');
      });
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });
  });

  describe('completion commit of the base task', () => {
    it('records the base worker HEAD as the completion commit of the base task', async () => {
      const { baseCommit } = await completedBaseWithDependent();
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: baseCommit },
      });
    });

    it('starts the dependent from the completion commit when the base worker branches from main and commits', async () => {
      const { base, dependent, baseCommit } = await completedBaseWithDependent();
      git(base.path, ['checkout', '-q', '-b', 'feat/three', 'HEAD~1']);
      commitFile(base.path, 'three.txt', 'three\n', 'Unrelated base work');
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });

    it('gives the dependent exactly the completion commit when the base worker takes its next task on the same branch', async () => {
      const { base, dependent, baseCommit } = await completedBaseWithDependent();
      commitFile(base.path, 'next.txt', 'next\n', 'Next task on the same branch');
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });

    it('counts the worker .claude/settings.json as uncommitted work at completion', async () => {
      await completedBaseWithDependent((base) => {
        mkdirSync(join(base.path, '.claude'), { recursive: true });
        writeFileSync(join(base.path, '.claude', 'settings.json'), '{}\n');
        return git(base.path, ['rev-parse', 'HEAD']);
      });
      const base = await teamReadTask(teamName, '1', repo);
      expect(base?.metadata?.worktree_completion_commit).toBeUndefined();
      expect(base?.metadata).toMatchObject({
        worktree_completion_refusal: expect.stringMatching(/uncommitted changes/),
      });
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed.ok).toBe(false);
      expect(JSON.stringify(claimed)).toMatch(/has no completion commit: worker worker-1 had uncommitted changes/);
    });

    it('records the reason instead of a base commit when the base worktree has uncommitted work', async () => {
      await completedBaseWithDependent((base) => {
        writeFileSync(join(base.path, 'notes.txt'), 'pending\n');
        return git(base.path, ['rev-parse', 'HEAD']);
      });
      const base = await teamReadTask(teamName, '1', repo);
      expect(base?.metadata?.worktree_completion_commit).toBeUndefined();
      expect(base?.metadata).toMatchObject({
        worktree_completion_refusal: expect.stringMatching(/uncommitted changes/),
      });
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed.ok).toBe(false);
      expect(JSON.stringify(claimed)).toMatch(/has no completion commit: worker worker-1 had uncommitted changes/);
    });

    it('commits the pending work and the worker .claude/settings.json at completion when auto-merge is enabled', async () => {
      let before = '';
      const { base } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
        mkdirSync(join(worker.path, '.claude'), { recursive: true });
        writeFileSync(join(worker.path, '.claude', 'settings.json'), '{}\n');
        before = git(worker.path, ['rev-parse', 'HEAD']);
        return before;
      }, { autoMerge: true });
      const completion = git(base.path, ['rev-parse', 'HEAD']);
      expect(completion).not.toBe(before);
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('.claude/settings.json\nnotes.txt');
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: completion },
      });
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
    });

    it('commits the worker edits to .claude/settings.json at completion and leaves the OMC hook file out', async () => {
      const { base } = await completedBaseWithDependent((worker) => {
        mkdirSync(join(worker.path, '.claude'), { recursive: true });
        writeFileSync(join(worker.path, '.claude', 'settings.json'), '{"theme":"dark"}\n');
        writeFileSync(join(worker.path, '.claude', 'settings.local.json'), JSON.stringify({
          hooks: {
            PostToolUse: [{
              matcher: 'Write|Edit|MultiEdit',
              hooks: [{ type: 'command', command: 'git commit -m "auto-commit by worker worker-1 at 2026-01-01"' }],
            }],
          },
        }, null, 2) + '\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('.claude/settings.json');
      expect(JSON.parse(git(base.path, ['show', 'HEAD:.claude/settings.json']))).toEqual({ theme: 'dark' });
    });

    it('refuses completion when the worker edited .claude/settings.json and auto-merge is off', async () => {
      await completedBaseWithDependent((worker) => {
        mkdirSync(join(worker.path, '.claude'), { recursive: true });
        writeFileSync(join(worker.path, '.claude', 'settings.json'), '{"theme":"dark"}\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      });
      const base = await teamReadTask(teamName, '1', repo);
      expect(base?.metadata).toMatchObject({
        worktree_completion_refusal: expect.stringMatching(/uncommitted changes/),
      });
    });

    it('refuses a claim by the base owner whose HEAD no longer holds the completion commit', async () => {
      const { base } = await completedBaseWithDependent();
      git(base.path, ['checkout', '-q', '-b', 'feat/three', 'HEAD~1']);
      const claimed = await teamClaimTask(teamName, '2', 'worker-1', null, repo);
      expect(claimed).toMatchObject({
        ok: false,
        error: 'stack_base_unavailable',
        reason: expect.stringMatching(/does not contain the base commit/),
      });
    });
  });

  describe('reclaiming a completed base task', () => {
    it('drops the stale completion commit when the reclaimed base completes with a refusal', async () => {
      writeTeamConfig(repo, 'named');
      const base = ensureWorkerWorktree(teamName, 'worker-1', repo, { mode: 'named', requireCleanLeader: false })!;
      ensureWorkerWorktree(teamName, 'worker-2', repo, { mode: 'named', requireCleanLeader: false });
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const firstClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!firstClaim.ok) throw new Error(`base claim failed: ${firstClaim.error}`);
      commitFile(base.path, 'base.txt', 'base\n', 'Base work');
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', firstClaim.claimToken, repo);
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: expect.any(String) },
      });

      const reclaimed = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      expect(reclaimed).toMatchObject({ ok: true });
      if (!reclaimed.ok) throw new Error(`base reclaim failed: ${reclaimed.error}`);
      writeFileSync(join(base.path, 'notes.txt'), 'pending\n');
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', reclaimed.claimToken, repo);

      const task = await teamReadTask(teamName, '1', repo);
      expect(task?.metadata?.worktree_completion_commit).toBeUndefined();
      expect(task?.metadata).toMatchObject({
        worktree_completion_refusal: expect.stringMatching(/uncommitted changes/),
      });
      await teamCreateTask(teamName, {
        subject: 'dependent', description: 'layer two', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: false, error: 'stack_base_unavailable' });
      expect(JSON.stringify(claimed)).toMatch(/has no completion commit: worker worker-1 had uncommitted changes/);
    });
  });

  describe('completion checks of the base worktree', () => {
    it('refuses a base that completes in an unfinished rebase, before committing or recording HEAD', async () => {
      const { base, baseCommit } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
        mkdirSync(resolve(worker.path, git(worker.path, ['rev-parse', '--git-path', 'rebase-merge'])), { recursive: true });
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
      const task = await teamReadTask(teamName, '1', repo);
      expect(task?.metadata).toMatchObject({
        worktree_completion_refusal: expect.stringMatching(/rebase in progress \(rebase-merge\)/),
      });
      expect(task?.metadata?.worktree_completion_commit).toBeUndefined();
    });

    it('refuses a base whose worktree the leader paused with .hook-paused, and commits nothing', async () => {
      const { base, baseCommit } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
        writeFileSync(join(worker.path, '.hook-paused'), '');
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
      const task = await teamReadTask(teamName, '1', repo);
      expect(task?.metadata).toMatchObject({
        worktree_completion_refusal: expect.stringMatching(/\.hook-paused/),
      });
      expect(task?.metadata?.worktree_completion_commit).toBeUndefined();
    });

    it('keeps the .omc/state bookkeeping of a worktree without a .gitignore out of the completion commit', async () => {
      const { base } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
        mkdirSync(join(worker.path, '.omc', 'state', 'sessions'), { recursive: true });
        writeFileSync(join(worker.path, '.omc', 'state', 'sessions', 'session.json'), '{}\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('notes.txt');
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
      });
    });

    it('does not refuse a base whose only untracked work is .omc/state bookkeeping', async () => {
      await completedBaseWithDependent((worker) => {
        mkdirSync(join(worker.path, '.omc', 'state', 'sessions'), { recursive: true });
        writeFileSync(join(worker.path, '.omc', 'state', 'sessions', 'session.json'), '{}\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      });
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: expect.any(String) },
      });
    });

    it('refuses a base whose worker edited a tracked root AGENTS.md', async () => {
      commitFile(repo, 'AGENTS.md', '# project agents\n', 'Project AGENTS');
      await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'AGENTS.md'), '# worker edits\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      });
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_refusal: expect.stringMatching(/uncommitted changes/) },
      });
    });

    it('does not refuse a base whose root AGENTS.md is still the installed overlay', async () => {
      commitFile(repo, 'AGENTS.md', '# project agents\n', 'Project AGENTS');
      await completedBaseWithDependent((worker) => {
        installWorktreeRootAgents(teamName, 'worker-1', repo, worker.path, '# managed overlay\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      });
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: expect.any(String) },
      });
    });

    it('refuses a base whose worker changed a tracked file under .claude', async () => {
      mkdirSync(join(repo, '.claude', 'commands'), { recursive: true });
      commitFile(repo, '.claude/commands/review.md', 'review\n', 'Project command');
      await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, '.claude', 'commands', 'review.md'), 'edited\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      });
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_refusal: expect.stringMatching(/uncommitted changes/) },
      });
    });

    it('retries the completion commit while the index lock is held, then records the commit', async () => {
      const { base } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
        const lock = resolve(worker.path, git(worker.path, ['rev-parse', '--git-path', 'index.lock']));
        writeFileSync(lock, '');
        setTimeout(() => rmSync(lock, { force: true }), 500);
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('notes.txt');
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
      });
    });

    it('retries a completion held back by .hook-paused until the leader releases it, then records the commit', async () => {
      const { base } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
        const paused = join(worker.path, '.hook-paused');
        writeFileSync(paused, '');
        setTimeout(() => rmSync(paused, { force: true }), 500);
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('notes.txt');
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
      });
    });

    it('commits pending work at completion when .claude and .omc are git-ignored', async () => {
      commitFile(repo, '.gitignore', '.claude/\n.omc/\n', 'Ignore harness state');
      const { base } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
        mkdirSync(join(worker.path, '.claude'), { recursive: true });
        writeFileSync(join(worker.path, '.claude', 'settings.json'), '{}\n');
        mkdirSync(join(worker.path, '.omc', 'state', 'sessions'), { recursive: true });
        writeFileSync(join(worker.path, '.omc', 'state', 'sessions', 'session.json'), '{}\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('notes.txt');
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
      });
    });

    it('records the completion of a clean worktree whose .claude and .omc are git-ignored', async () => {
      commitFile(repo, '.gitignore', '.claude/\n.omc/\n', 'Ignore harness state');
      const { base } = await completedBaseWithDependent((worker) => {
        mkdirSync(join(worker.path, '.claude'), { recursive: true });
        writeFileSync(join(worker.path, '.claude', 'settings.json'), '{}\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
      });
    });

    it('commits worker .claude files under auto-merge, but not the OMC hook file settings.local.json or the installed overlay AGENTS.md', async () => {
      commitFile(repo, 'AGENTS.md', '# project agents\n', 'Project AGENTS');
      mkdirSync(join(repo, '.claude', 'commands'), { recursive: true });
      commitFile(repo, '.claude/settings.json', '{}\n', 'Project settings');
      commitFile(repo, '.claude/commands/review.md', 'review\n', 'Project command');
      const { base } = await completedBaseWithDependent((worker) => {
        writeFileSync(join(worker.path, '.claude', 'settings.json'), '{"edited":true}\n');
        writeFileSync(join(worker.path, '.claude', 'settings.local.json'), '{"hooks":{}}\n');
        writeFileSync(join(worker.path, '.claude', 'commands', 'review.md'), 'edited\n');
        writeFileSync(join(worker.path, '.claude', 'commands', 'new.md'), 'new\n');
        installWorktreeRootAgents(teamName, 'worker-1', repo, worker.path, '# managed overlay\n');
        return git(worker.path, ['rev-parse', 'HEAD']);
      }, { autoMerge: true });
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('.claude/commands/new.md\n.claude/commands/review.md\n.claude/settings.json');
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
      });
    });

    it('records the completion commit when the auto-commit loses a race with the poller and the worktree is clean', async () => {
      commitRace.active = true;
      try {
        const { base } = await completedBaseWithDependent((worker) => {
          writeFileSync(join(worker.path, 'notes.txt'), 'pending\n');
          return git(worker.path, ['rev-parse', 'HEAD']);
        }, { autoMerge: true });
        expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('notes.txt');
        await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
          metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
        });
      } finally {
        commitRace.active = false;
      }
    });

    it('neither commits nor records completion metadata while OMC_TEAM_STACK_BASE is off', async () => {
      delete process.env.OMC_TEAM_STACK_BASE;
      writeTeamConfig(repo, 'named');
      enableAutoMerge(repo);
      const base = ensureWorkerWorktree(teamName, 'worker-1', repo, { mode: 'named', requireCleanLeader: false })!;
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      const before = git(base.path, ['rev-parse', 'HEAD']);
      writeFileSync(join(base.path, 'notes.txt'), 'pending\n');
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      expect(git(base.path, ['rev-parse', 'HEAD'])).toBe(before);
      const task = await teamReadTask(teamName, '1', repo);
      expect(Object.keys(task?.metadata ?? {}).filter((key) => key.startsWith('worktree_completion'))).toEqual([]);
    });

    it('commits and records the completion of a team started with the switch, though the completing process lacks it', async () => {
      writeTeamConfig(repo, 'named');
      enableAutoMerge(repo);
      const base = ensureWorkerWorktree(teamName, 'worker-1', repo, { mode: 'named', requireCleanLeader: false })!;
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      const before = git(base.path, ['rev-parse', 'HEAD']);
      writeFileSync(join(base.path, 'notes.txt'), 'pending\n');
      delete process.env.OMC_TEAM_STACK_BASE;
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      expect(git(base.path, ['rev-parse', 'HEAD'])).not.toBe(before);
      await expect(teamReadTask(teamName, '1', repo)).resolves.toMatchObject({
        metadata: { worktree_completion_commit: git(base.path, ['rev-parse', 'HEAD']) },
      });
    });

    it('records no completion commit for a team started without the switch, even when the completing process carries it', async () => {
      delete process.env.OMC_TEAM_STACK_BASE;
      writeTeamConfig(repo, 'named');
      process.env.OMC_TEAM_STACK_BASE = '1';
      enableAutoMerge(repo);
      const base = ensureWorkerWorktree(teamName, 'worker-1', repo, { mode: 'named', requireCleanLeader: false })!;
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      const before = git(base.path, ['rev-parse', 'HEAD']);
      writeFileSync(join(base.path, 'notes.txt'), 'pending\n');
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      expect(git(base.path, ['rev-parse', 'HEAD'])).toBe(before);
      const task = await teamReadTask(teamName, '1', repo);
      expect(Object.keys(task?.metadata ?? {}).filter((key) => key.startsWith('worktree_completion'))).toEqual([]);
    });

    it('commits the new .claude files of every attempt when a retry follows a stale index lock', async () => {
      writeTeamConfig(repo, 'named');
      enableAutoMerge(repo);
      const base = ensureWorkerWorktree(teamName, 'worker-1', repo, { mode: 'named', requireCleanLeader: false })!;
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      const before = git(base.path, ['rev-parse', 'HEAD']);
      mkdirSync(join(base.path, '.claude'), { recursive: true });
      writeFileSync(join(base.path, '.claude', 'notes.json'), '{}\n');
      writeFileSync(join(base.path, 'notes.txt'), 'pending\n');
      commitRace.stageThenLock = true;
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      expect(git(base.path, ['rev-parse', 'HEAD'])).not.toBe(before);
      expect(git(base.path, ['show', '--name-only', '--format=', 'HEAD'])).toBe('.claude/late.json\n.claude/notes.json\nnotes.txt');
    });
  });

  describe('explanation of a base without a completion commit', () => {
    it('names a new base task, not a second completion, when the base worker had no worktree', async () => {
      writeTeamConfig(repo, 'named');
      ensureWorkerWorktree(teamName, 'worker-2', repo, { mode: 'named', requireCleanLeader: false });
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      await teamCreateTask(teamName, {
        subject: 'dependent', description: 'layer two', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      const text = JSON.stringify(claimed);
      expect(text).toMatch(/has no completion commit: its worker had no worktree when it completed/);
      expect(text).toMatch(/Create a new base task, or create this task without base_task_id/);
      expect(text).not.toMatch(/Complete the base task/);
    });
  });

  describe('claim with edge cases of the base worker', () => {
    it('withdraws the claim while the base task has no owner', async () => {
      writeTeamConfig(repo, 'named');
      ensureWorkerWorktree(teamName, 'worker-2', repo, { mode: 'named', requireCleanLeader: false });
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      await teamCreateTask(teamName, {
        subject: 'dependent', description: 'layer two', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: false });
      await expect(teamReadTask(teamName, '2', repo)).resolves.toMatchObject({ status: 'pending' });
    });

    it('claims a dependent task on a resumed branch when the claiming worker owns the base', async () => {
      writeTeamConfig(repo, 'named');
      const worker = ensureWorkerWorktree(teamName, 'worker-1', repo, {
        mode: 'named',
        requireCleanLeader: false,
        resumeBranch: 'feat/layer-1',
      })!;
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      const baseCommit = commitFile(worker.path, 'base.txt', 'base\n', 'Base work');
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      await teamCreateTask(teamName, {
        subject: 'dependent', description: 'layer two', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      const claimed = await teamClaimTask(teamName, '2', 'worker-1', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(worker.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });

    it('claims a stacked task for another worker when the base worker resumed a named branch', async () => {
      writeTeamConfig(repo, 'named');
      const base = ensureWorkerWorktree(teamName, 'worker-1', repo, {
        mode: 'named',
        requireCleanLeader: false,
        resumeBranch: 'feat/layer-1',
      })!;
      const dependent = ensureWorkerWorktree(teamName, 'worker-2', repo, {
        mode: 'named',
        requireCleanLeader: false,
      })!;
      await teamCreateTask(teamName, { subject: 'base', description: 'base work', status: 'pending' }, repo);
      const baseClaim = await teamClaimTask(teamName, '1', 'worker-1', null, repo);
      if (!baseClaim.ok) throw new Error(`base claim failed: ${baseClaim.error}`);
      const baseCommit = commitFile(base.path, 'base.txt', 'base\n', 'Base work');
      await teamTransitionTaskStatus(teamName, '1', 'in_progress', 'completed', baseClaim.claimToken, repo);
      await teamCreateTask(teamName, {
        subject: 'dependent', description: 'layer two', status: 'pending', depends_on: ['1'], base_task_id: '1',
      }, repo);
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    });
  });

  describe('managed root AGENTS.md on a stacked claim', () => {
    it('installs the managed root AGENTS.md again when the worker deleted it, then claims', async () => {
      // The overlay of a worktree without an AGENTS.md of its own is restored from the saved copy, as an interrupted install leaves it.
      const { dependent, baseCommit } = await completedBaseWithDependent();
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      rmSync(join(dependent.path, 'AGENTS.md'));
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
      expect(readFileSync(join(dependent.path, 'AGENTS.md'), 'utf-8')).toBe('# managed overlay\n');
    });

    it('removes a worktree whose overlay an interrupted install never wrote', async () => {
      const { dependent } = await completedBaseWithDependent();
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      rmSync(join(dependent.path, 'AGENTS.md'));
      expect(() => checkWorkerWorktreeRemovalSafety(teamName, 'worker-2', repo)).not.toThrow();
    });

    it('keeps the worktree when the worker deleted a tracked root AGENTS.md', async () => {
      commitFile(repo, 'AGENTS.md', '# project agents\n', 'Project AGENTS');
      const { dependent } = await completedBaseWithDependent();
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      rmSync(join(dependent.path, 'AGENTS.md'));
      expect(() => checkWorkerWorktreeRemovalSafety(teamName, 'worker-2', repo)).toThrow(/agents_dirty/);
    });

    it('withdraws the claim when the worker deleted a tracked root AGENTS.md', async () => {
      commitFile(repo, 'AGENTS.md', '# project agents\n', 'Project AGENTS');
      const { dependent } = await completedBaseWithDependent();
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      rmSync(join(dependent.path, 'AGENTS.md'));
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({
        ok: false,
        error: 'stack_base_unavailable',
        reason: expect.stringMatching(/agents_dirty/),
      });
    });

    it('withdraws the claim when the worker edited the managed root AGENTS.md', async () => {
      const { dependent } = await completedBaseWithDependent();
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      writeFileSync(join(dependent.path, 'AGENTS.md'), '# worker edits\n');
      const headBefore = git(dependent.path, ['rev-parse', 'HEAD']);
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: false, error: 'stack_base_unavailable' });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(headBefore);
    });

    // symlinkSync needs Developer Mode or administrator rights on Windows, so only this test is skipped there.
    it.skipIf(process.platform === 'win32')('withdraws the claim when the worker replaced the managed root AGENTS.md with a link to the same text', async () => {
      const { dependent } = await completedBaseWithDependent();
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      const copy = join(dependent.path, '..', 'overlay-copy.md');
      writeFileSync(copy, '# managed overlay\n');
      rmSync(join(dependent.path, 'AGENTS.md'));
      symlinkSync(copy, join(dependent.path, 'AGENTS.md'));
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({
        ok: false,
        error: 'stack_base_unavailable',
        reason: expect.stringMatching(/agents_dirty/),
      });
    });

    it('claims when the base commit changes AGENTS.md and the dependent worktree holds the overlay', async () => {
      // The base commit a stacked claim starts from is its completion commit, so the AGENTS.md change is part of the base work.
      const { dependent, baseCommit } = await completedBaseWithDependent((base) => commitFile(base.path, 'AGENTS.md', '# base agents\n', 'Base AGENTS'));
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
      expect(readFileSync(join(dependent.path, 'AGENTS.md'), 'utf-8')).toBe(composeRootAgents('# managed overlay\n', '# base agents\n'));
    });

    it('keeps the overlay when the base commit changes a root AGENTS.md that the worker tracks', async () => {
      commitFile(repo, 'AGENTS.md', '# project agents\n', 'Project AGENTS');
      // The base commit a stacked claim starts from is its completion commit, so the AGENTS.md change is part of the base work.
      const { dependent, baseCommit } = await completedBaseWithDependent((base) => commitFile(base.path, 'AGENTS.md', '# base agents\n', 'Base AGENTS'));
      installWorktreeRootAgents(teamName, 'worker-2', repo, dependent.path, '# managed overlay\n');
      const claimed = await teamClaimTask(teamName, '2', 'worker-2', null, repo);
      expect(claimed).toMatchObject({ ok: true });
      expect(git(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
      expect(readFileSync(join(dependent.path, 'AGENTS.md'), 'utf-8')).toBe(composeRootAgents('# managed overlay\n', '# base agents\n'));
    });
  });

  describe('update-task keeps the base dependency', () => {
    it('rejects an update that sets base_task_id', async () => {
      await completedBaseWithDependent();
      await expect(teamUpdateTask(teamName, '2', { base_task_id: '1' }, repo))
        .rejects.toThrow(/stack_base_immutable/);
    });

    it('rejects a blocked_by update that drops the base from depends_on', async () => {
      await completedBaseWithDependent();
      await expect(teamUpdateTask(teamName, '2', { blocked_by: [] }, repo))
        .rejects.toThrow(/stack_base_not_dependency/);
      await expect(teamReadTask(teamName, '2', repo)).resolves.toMatchObject({ depends_on: ['1'], base_task_id: '1' });
    });
  });

  describe('team API create-task', () => {
    it('stores depends_on and base_task_id from an API create-task call', async () => {
      writeTeamConfig(repo, 'named');
      await teamCreateTask(teamName, { subject: 'one', description: 'first', status: 'pending' }, repo);
      const result = await executeTeamApiOperation('create-task', {
        team_name: teamName,
        subject: 'two',
        description: 'second',
        depends_on: ['1'],
        base_task_id: '1',
      }, repo);
      expect(result).toMatchObject({ ok: true, data: { task: { depends_on: ['1'], base_task_id: '1' } } });
    });
  });
});
