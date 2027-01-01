import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { reserveTeamInstance } from '../team-instance.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';
import { teamStateRoot } from '../state-paths.js';

const TEAM_INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
// A platform-shaped start identity for a pid that does not exist: isProcessIdentityDead() reads it as a dead owner.
const DEAD_OWNER = {
  pid: 999999,
  process_started_at: process.platform === 'darwin' ? 'darwin:1700000000:123456' : 'linux:424242',
};

const tmuxMocks = vi.hoisted(() => ({
  tmuxServerIdentity: {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  },
  getOwnedWorkerLiveness: vi.fn(async (_ownership: unknown) => 'dead' as const),
  killOwnedWorkerPane: vi.fn(async () => undefined),
  killTeamSession: vi.fn(async () => true),
}));

vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    getOwnedWorkerLiveness: tmuxMocks.getOwnedWorkerLiveness,
    killOwnedWorkerPane: tmuxMocks.killOwnedWorkerPane,
    killTeamSession: tmuxMocks.killTeamSession,
  };
});

describe('shutdownTeamV2 after a release that did not finish', () => {
  let repoDir: string;
  let previousOmcStateDir: string | undefined;

  beforeEach(() => {
    previousOmcStateDir = process.env.OMC_STATE_DIR;
    tmuxMocks.getOwnedWorkerLiveness.mockClear();
    tmuxMocks.killOwnedWorkerPane.mockClear();
    tmuxMocks.killTeamSession.mockClear();
    repoDir = mkdtempSync(join(homedir(), 'omc-shutdown-after-failed-release-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
    process.env.OMC_STATE_DIR = join(repoDir, '.omc-state');
  });

  afterEach(() => {
    if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousOmcStateDir;
    rmSync(repoDir, { recursive: true, force: true });
  });

  /**
   * A team with one worker (worker-2), the worker a release was taking away. `proven` marks its pane as one that never spawned a
   * provider, so the shutdown can finish without a launch attempt; without it the shutdown cannot prove the worker gone and preserves.
   */
  async function writeTeam(
    teamName: string,
    options: { fence?: Record<string, unknown>; proven: boolean },
  ): Promise<string> {
    await reserveTeamInstance({ teamName, cwd: repoDir, instanceId: TEAM_INSTANCE_ID });
    const teamRoot = teamStateRoot(repoDir, teamName);
    mkdirSync(join(teamRoot, 'workers', 'worker-2'), { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    const now = new Date().toISOString();
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%78',
        ...(options.proven ? { proven_unspawned_pane: true } : {}),
      }],
      created_at: now,
      tmux_session: `${teamName}:0`,
      tmux_window_owned: false,
      lifecycle_state: 'active',
      state_revision: 4,
      next_task_id: 1,
      ...(options.fence ? { active_scale_down: options.fence } : {}),
    }));
    return configPath;
  }

  function scaleDownFence(phase: 'draining' | 'effects' | 'failed', owner: typeof DEAD_OWNER | { pid: number; process_started_at: string }) {
    const now = new Date().toISOString();
    return {
      operation_id: `scale-down-${phase}`,
      phase,
      instance_id: TEAM_INSTANCE_ID,
      pid: owner.pid,
      process_started_at: owner.process_started_at,
      workers: [{ name: 'worker-2', pane_id: '%78' }],
      state_revision: 4,
      created_at: now,
      updated_at: now,
      ...(phase === 'failed' ? { failure_reason: 'task_release_failed:7' } : {}),
    };
  }

  const liveOwner = () => ({ pid: process.pid, process_started_at: currentProcessStartIdentity() ?? 'unavailable' });

  it('closes the team when the release failed and its owner is dead', async () => {
    const teamName = 'shutdown-failed-dead-owner';
    const configPath = await writeTeam(teamName, {
      fence: scaleDownFence('failed', DEAD_OWNER),
      proven: true,
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true }))
      .resolves.toEqual({ outcome: 'cleaned' });

    // The worker whose release failed is still in the config, so the shutdown checked its pane.
    expect(tmuxMocks.getOwnedWorkerLiveness).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%78' }));
    expect(existsSync(configPath)).toBe(false);
  });

  it('closes the team when the release failed and its owner is still alive', async () => {
    const teamName = 'shutdown-failed-live-owner';
    const configPath = await writeTeam(teamName, {
      fence: scaleDownFence('failed', liveOwner()),
      proven: true,
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true }))
      .resolves.toEqual({ outcome: 'cleaned' });

    expect(existsSync(configPath)).toBe(false);
  });

  it.each([
    ['draining', 'shutdown_blocked:active_scale_down:scale-down-draining'],
    ['effects', 'shutdown_blocked:active_scale_down:scale-down-effects'],
  ] as const)('refuses a %s release whose owner is alive, before any pane is touched', async (phase, message) => {
    const teamName = `shutdown-${phase}-live-owner`;
    const configPath = await writeTeam(teamName, {
      fence: scaleDownFence(phase, liveOwner()),
      proven: true,
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true })).rejects.toThrow(message);

    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      lifecycle_state: 'active',
      active_scale_down: { operation_id: `scale-down-${phase}`, phase },
    });
    expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
  });

  it.each(['draining', 'effects'] as const)('closes a %s release whose owner is dead', async (phase) => {
    const teamName = `shutdown-${phase}-dead-owner`;
    const configPath = await writeTeam(teamName, {
      fence: scaleDownFence(phase, DEAD_OWNER),
      proven: true,
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true }))
      .resolves.toEqual({ outcome: 'cleaned' });

    expect(existsSync(configPath)).toBe(false);
  });

  it('puts the failed scale-down fence back when the shutdown is preserved', async () => {
    const teamName = 'shutdown-failed-preserved';
    const configPath = await writeTeam(teamName, {
      fence: scaleDownFence('failed', DEAD_OWNER),
      proven: false,
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    // No launch attempt and no proof of an unspawned pane: the worker cannot be shown gone, so the shutdown is preserved.
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true }))
      .resolves.toEqual({ outcome: 'preserved', reason: 'provider_cleanup_unverified', workers: ['worker-2'] });

    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      lifecycle_state: 'active',
      active_scale_down: { operation_id: 'scale-down-failed', phase: 'failed', workers: [{ name: 'worker-2', pane_id: '%78' }] },
    });
  });
});
