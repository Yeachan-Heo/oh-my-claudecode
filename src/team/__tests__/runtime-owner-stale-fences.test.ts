import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmuxMocks = vi.hoisted(() => {
  const tmuxServerIdentity = {
    socket_path: '/tmp/omc-stale-fence-test.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  return {
    tmuxServerIdentity,
    killWorkerPanes: vi.fn(async () => undefined),
    killTeamSession: vi.fn(async () => true),
    isWorkerAlive: vi.fn(async () => false),
    getWorkerLiveness: vi.fn(async () => 'dead' as const),
    getOwnedWorkerLiveness: vi.fn(async () => 'dead' as const),
    observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
    adoptWorkerPaneOwnership: vi.fn(async () => ({
      ok: true as const,
      ownership: {
        provider: 'tmux',
        providerTarget: '%1',
        paneId: '%1',
        splitTarget: '',
        leaderPaneId: '',
        reservedPaneIds: [],
        source: 'adopted' as const,
        tmuxServerIdentity,
      },
    })),
    killOwnedWorkerPane: vi.fn(async () => undefined),
    verifyTeamTargetOwnership: vi.fn(async () => ({ kind: 'owned' as const })),
    observeTeamSessionTargetPresence: vi.fn(async () => ({ kind: 'owned' as const })),
  };
});

vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    killWorkerPanes: tmuxMocks.killWorkerPanes,
    killTeamSession: tmuxMocks.killTeamSession,
    isWorkerAlive: tmuxMocks.isWorkerAlive,
    getWorkerLiveness: tmuxMocks.getWorkerLiveness,
    getOwnedWorkerLiveness: tmuxMocks.getOwnedWorkerLiveness,
    observeTmuxServerIdentity: tmuxMocks.observeTmuxServerIdentity,
    adoptWorkerPaneOwnership: tmuxMocks.adoptWorkerPaneOwnership,
    killOwnedWorkerPane: tmuxMocks.killOwnedWorkerPane,
    verifyTeamTargetOwnership: tmuxMocks.verifyTeamTargetOwnership,
    observeTeamSessionTargetPresence: tmuxMocks.observeTeamSessionTargetPresence,
  };
});

import { reserveTeamInstance } from '../team-instance.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  publishOwnerEpoch,
} from '../team-owner-epoch.js';

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';

function bumpTicks(identity: string): string {
  const linux = /^linux:(\d+)$/.exec(identity);
  if (linux) return `linux:${Number(linux[1]) + 1}`;
  const win32 = /^win32:(\d+)$/.exec(identity);
  if (win32) return `win32:${Number(win32[1]) + 1}`;
  const darwin = /^darwin:(\d+):(\d+)$/.exec(identity);
  if (darwin) {
    const micros = Number(darwin[2]);
    return micros >= 999_999
      ? `darwin:${Number(darwin[1]) + 1}:1`
      : `darwin:${darwin[1]}:${micros + 1}`;
  }
  return identity;
}

function bumpStrict(identity: string): string {
  const linux = /^linux:([^:]+):(\d+)$/.exec(identity);
  if (linux) return `linux:${linux[1]}:${Number(linux[2]) + 1}`;
  return bumpTicks(identity);
}

describe('shutdownTeamV2 stale crash fences of a stopped owner', () => {
  let repoDir: string;
  let previousOmcStateDir: string | undefined;

  beforeEach(() => {
    previousOmcStateDir = process.env.OMC_STATE_DIR;
    repoDir = mkdtempSync(join(tmpdir(), 'omc-stale-owner-fence-'));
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

  async function seedDeadOwnerWithFence(fence: 'active_recovery' | 'active_scale_down' | 'active_scale_up') {
    const tag = fence === 'active_recovery' ? 'rec' : fence === 'active_scale_down' ? 'down' : 'up';
    const teamName = `stale-${tag}-${Date.now().toString(36)}`;
    await reserveTeamInstance({ teamName, cwd: repoDir, instanceId: INSTANCE_ID });
    const teamRoot = teamStateRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const now = new Date().toISOString();
    const start = currentProcessStartIdentity();
    const strict = currentStrictProcessStartIdentity();
    if (!start || !strict) throw new Error('fixture process identity unavailable');
    const owner = publishOwnerEpoch(repoDir, teamName, 1, {
      pid: 2_147_483_647,
      processStartedAt: bumpTicks(start),
      serviceOwnerStartedAt: bumpStrict(strict),
      nonce: 'dead-fence-owner',
    });
    const fenceFields = {
      state_revision: 2,
      pid: owner.pid,
      process_started_at: owner.process_started_at,
      created_at: now,
      updated_at: now,
    };
    const active = fence === 'active_recovery'
      ? {
          active_recovery: {
            request_id: 'stale-request',
            recovery_id: 'stale-recovery',
            worker_name: 'worker-1',
            owner_epoch: owner.epoch,
            owner_nonce: owner.nonce,
            phase: 'reserved',
            ...fenceFields,
          },
        }
      : fence === 'active_scale_down'
        ? {
            active_scale_down: {
              operation_id: 'stale-scale-down',
              phase: 'draining',
              workers: [],
              ...fenceFields,
            },
          }
        : {
            active_scale_up: {
              operation_id: 'stale-scale-up',
              phase: 'effects',
              ...fenceFields,
            },
          };
    const configPath = absPath(repoDir, TeamPaths.config(teamName));
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      instance_id: INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'stale crash fence shutdown',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: now,
      tmux_session: `${teamName}:0`,
      next_task_id: 1,
      lifecycle_state: 'active',
      state_revision: 2,
      runtime_owner_epoch: owner,
      service_descriptor: {
        schema_version: 1,
        service_generation: 1,
        service_attempt_id: 'launch',
        workspace_root: repoDir,
        leader_branch: 'feature',
        auto_merge_enabled: true,
        cadence_policy: 'worker-auto-commit-v1',
      },
      ...active,
    }));
    writeFileSync(
      absPath(repoDir, TeamPaths.config(teamName)).replace(/config\.json$/, 'manifest.json'),
      JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity }),
    );
    return { teamName, configPath };
  }

  it.each(['active_recovery', 'active_scale_down', 'active_scale_up'] as const)(
    'cleans up a dead owner with a stale %s fence once its group is stopped',
    async (kind) => {
      const { teamName, configPath } = await seedDeadOwnerWithFence(kind);
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2(teamName, repoDir, {
        force: true,
        timeoutMs: 0,
        instanceId: INSTANCE_ID,
      })).resolves.toEqual({ outcome: 'cleaned' });
      expect(existsSync(configPath)).toBe(false);
    },
    20_000,
  );
});
