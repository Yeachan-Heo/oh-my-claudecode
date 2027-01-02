import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsFault = vi.hoisted(() => {
  const state = {
    armed: false,
    once: true,
    path: '',
    stackNeedle: '',
    triggered: 0,
  };
  const matches = (args: unknown[]): boolean =>
    state.armed
    && String(args[0]) === state.path
    && (!state.stackNeedle || new Error().stack?.includes(state.stackNeedle) === true);
  const hit = (): void => {
    state.triggered += 1;
    if (state.once) state.armed = false;
  };
  const withFaults = async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    const realReadFileSync = actual.readFileSync as (...args: unknown[]) => unknown;
    const realExistsSync = actual.existsSync as (...args: unknown[]) => unknown;
    const realLstatSync = actual.lstatSync as (...args: unknown[]) => unknown;
    return {
      ...actual,
      readFileSync: (...args: unknown[]) => {
        if (matches(args)) {
          hit();
          throw Object.assign(new Error('EIO: injected read failure'), { code: 'EIO' });
        }
        return realReadFileSync(...args);
      },
      existsSync: (...args: unknown[]) => {
        if (matches(args)) {
          hit();
          return false;
        }
        return realExistsSync(...args);
      },
      lstatSync: (...args: unknown[]) => {
        if (matches(args)) {
          hit();
          throw Object.assign(new Error('EIO: injected lstat failure'), { code: 'EIO' });
        }
        return realLstatSync(...args);
      },
    };
  };
  return { state, withFaults };
});
vi.mock('fs', fsFault.withFaults);
vi.mock('node:fs', fsFault.withFaults);

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupTeamWorktrees,
  ensureWorkerWorktree,
  installWorktreeRootAgents,
  isInstalledRootAgentsOverlay,
} from '../git-worktree.js';
import { completionMetadataFor } from '../team-ops.js';
import { teamStateRoot } from '../state-paths.js';
import { startFallbackPoller } from '../worker-commit-cadence.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function armFault(path: string, stackNeedle: string, once: boolean): void {
  fsFault.state.armed = true;
  fsFault.state.once = once;
  fsFault.state.path = path;
  fsFault.state.stackNeedle = stackNeedle;
  fsFault.state.triggered = 0;
}

function writeCompletionConfig(root: string, teamName: string, workerName: string): void {
  const dir = teamStateRoot(root, teamName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    stack_base: true,
    name: teamName,
    task: 'overlay eio',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: workerName, index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-12-18T00:00:00.000Z',
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
    worktree_mode: 'named',
    service_descriptor: {
      schema_version: 1,
      service_generation: 1,
      service_attempt_id: 'overlay-eio-test',
      auto_merge_enabled: true,
      workspace_root: root,
      leader_branch: git(root, ['branch', '--show-current']),
      cadence_policy: 'worker-auto-commit-v1',
    },
  }, null, 2), 'utf-8');
}

describe('worker commit cadence overlay verification failures', () => {
  const teamName = 'overlay-eio-team';
  const workerName = 'worker-1';
  const roots: string[] = [];

  beforeEach(() => {
    armFault('', '', true);
    fsFault.state.armed = false;
  });

  afterEach(() => {
    fsFault.state.armed = false;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function setup(prefix: string): { root: string; worktree: string; backupPath: string } {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    git(root, ['init', '-q']);
    git(root, ['config', 'user.name', 'Test']);
    git(root, ['config', 'user.email', 'test@example.com']);
    writeFileSync(join(root, 'AGENTS.md'), '# project agents\n');
    writeFileSync(join(root, 'base.txt'), 'base\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'initial']);
    const info = ensureWorkerWorktree(teamName, workerName, root, { mode: 'named', requireCleanLeader: false });
    if (!info) throw new Error('worktree was not created');
    installWorktreeRootAgents(teamName, workerName, root, info.path, '# managed overlay\n');
    return {
      root,
      worktree: info.path,
      backupPath: join(teamStateRoot(root, teamName), 'workers', workerName, 'worktree-root-agents.json'),
    };
  }

  it('defers an initial sweep on one EIO and commits only worker output on retry', async () => {
    const { root, worktree, backupPath } = setup('omc-cadence-sweep-eio-');
    writeFileSync(join(worktree, 'notes.txt'), 'worker output\n');
    const baseHead = git(worktree, ['rev-parse', 'HEAD']);
    const branch = git(worktree, ['branch', '--show-current']);
    armFault(backupPath, 'readRootAgentsBackup', true);
    const handle = startFallbackPoller(worktree, workerName, root, {
      intervalMs: 100,
      initialSweep: { repoRoot: root, teamName },
    });
    try {
      await waitFor(() => fsFault.state.triggered > 0);
      expect(git(worktree, ['rev-parse', 'HEAD'])).toBe(baseHead);
      await waitFor(() => git(worktree, ['rev-parse', 'HEAD']) !== baseHead);
      expect(fsFault.state.triggered).toBe(1);
      expect(git(worktree, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['notes.txt']);
      handle.stop();
      git(root, ['merge', '--ff-only', branch]);
      expect(readFileSync(join(root, 'AGENTS.md'), 'utf-8')).toBe('# project agents\n');
    } finally {
      handle.stop();
      cleanupTeamWorktrees(teamName, root);
    }
  });

  it('reports an unreadable installed AGENTS.md as unverifiable instead of a confirmed non-overlay', () => {
    const { root, worktree } = setup('omc-cadence-overlay-eio-');
    armFault(join(worktree, 'AGENTS.md'), 'isInstalledRootAgentsOverlay', true);
    expect(isInstalledRootAgentsOverlay(root, teamName, workerName, worktree)).toBeUndefined();
    expect(fsFault.state.triggered).toBe(1);
    expect(isInstalledRootAgentsOverlay(root, teamName, workerName, worktree)).toBe(true);
  });

  it('retries a completion commit after one overlay read EIO without committing the overlay', async () => {
    const { root, worktree, backupPath } = setup('omc-completion-eio-');
    writeFileSync(join(worktree, 'notes.txt'), 'worker output\n');
    writeCompletionConfig(root, teamName, workerName);
    const baseHead = git(worktree, ['rev-parse', 'HEAD']);
    armFault(backupPath, 'readRootAgentsBackup', true);
    try {
      const metadata = await completionMetadataFor(teamName, root, workerName);
      expect(fsFault.state.triggered).toBe(1);
      const commit = metadata?.worktree_completion_commit as string;
      expect(commit).toBe(git(worktree, ['rev-parse', 'HEAD']));
      expect(commit).not.toBe(baseHead);
      expect(git(worktree, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['notes.txt']);
      expect(git(worktree, ['show', `${commit}:AGENTS.md`])).toBe('# project agents');
    } finally {
      fsFault.state.armed = false;
      cleanupTeamWorktrees(teamName, root);
    }
  });

  it('refuses completion and commits nothing while the overlay stays unreadable', async () => {
    const { root, worktree, backupPath } = setup('omc-completion-stuck-eio-');
    writeFileSync(join(worktree, 'notes.txt'), 'worker output\n');
    writeCompletionConfig(root, teamName, workerName);
    const baseHead = git(worktree, ['rev-parse', 'HEAD']);
    armFault(backupPath, 'readRootAgentsBackup', false);
    try {
      const metadata = await completionMetadataFor(teamName, root, workerName);
      expect(metadata?.worktree_completion_commit).toBeUndefined();
      expect(metadata?.worktree_completion_refusal).toMatch(/could not verify its root AGENTS\.md overlay/);
      expect(git(worktree, ['rev-parse', 'HEAD'])).toBe(baseHead);
      expect(fsFault.state.triggered).toBeGreaterThan(1);
    } finally {
      fsFault.state.armed = false;
      cleanupTeamWorktrees(teamName, root);
    }
  });

  it('defers auto-commit while the .hook-paused sentinel cannot be checked, then commits once it can', async () => {
    const { root, worktree } = setup('omc-cadence-paused-eio-');
    writeFileSync(join(worktree, 'notes.txt'), 'worker output\n');
    const sentinel = join(worktree, '.hook-paused');
    writeFileSync(sentinel, '');
    const baseHead = git(worktree, ['rev-parse', 'HEAD']);
    armFault(sentinel, 'isHookPaused', false);
    const handle = startFallbackPoller(worktree, workerName, root, {
      intervalMs: 50,
      initialSweep: { repoRoot: root, teamName },
    });
    try {
      await waitFor(() => fsFault.state.triggered > 0);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(git(worktree, ['rev-parse', 'HEAD'])).toBe(baseHead);
      fsFault.state.armed = false;
      rmSync(sentinel, { force: true });
      await waitFor(() => git(worktree, ['rev-parse', 'HEAD']) !== baseHead);
      expect(git(worktree, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['notes.txt']);
    } finally {
      fsFault.state.armed = false;
      handle.stop();
      cleanupTeamWorktrees(teamName, root);
    }
  });
});
