import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { inspectScaleUpDescendants } from '../runtime-owner-process-tree.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  isProcessIdentityDead,
  publishOwnerEpoch,
} from '../team-owner-epoch.js';
import type { TeamRuntimeOwnerEpoch } from '../types.js';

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
  let teamSequence = 0;
  const startedPids: number[] = [];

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
    for (const pid of startedPids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // best-effort cleanup for a process this test started
      }
    }
    if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousOmcStateDir;
    rmSync(repoDir, { recursive: true, force: true });
  });

  function newTeamName(tag: string): string {
    teamSequence += 1;
    return `stale-${tag}-${Date.now().toString(36)}-${teamSequence}`;
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('waitFor timed out');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  function spawnLiveProcess(): ChildProcess {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    if (!child.pid) throw new Error('live child process did not start');
    startedPids.push(child.pid);
    return child;
  }

  async function stopProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 2_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async function spawnDetachedLeaderWithChild(): Promise<{ leader: ChildProcess; leaderPid: number; childPid: number }> {
    const script = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(String(child.pid) + '\\n');
      setInterval(() => {}, 1000);
    `;
    const leader = spawn(process.execPath, ['-e', script], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (!leader.pid) throw new Error('detached leader did not start');
    const leaderPid = leader.pid;
    startedPids.push(leaderPid);
    let output = '';
    const childPid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('leader did not report child')), 5_000);
      leader.once('error', error => {
        clearTimeout(timer);
        reject(error);
      });
      leader.stdout?.setEncoding('utf8');
      leader.stdout?.on('data', (chunk: string) => {
        output += chunk;
        const match = /^(\d+)\s*\n/.exec(output);
        if (!match) return;
        clearTimeout(timer);
        resolve(Number(match[1]));
      });
    });
    startedPids.push(childPid);
    return { leader, leaderPid, childPid };
  }

  function writeOwnerTeamConfig(
    teamName: string,
    owner: TeamRuntimeOwnerEpoch,
    active: Record<string, unknown> = {},
  ): string {
    const teamRoot = teamStateRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const now = new Date().toISOString();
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
    return configPath;
  }

  async function seedDeadOwnerWithFence(
    fence: 'active_recovery' | 'active_scale_down' | 'active_scale_up',
    overrides: {
      fencePid?: number;
      fenceProcessStartedAt?: string;
      recoveryOwnerEpoch?: number;
      recoveryOwnerNonce?: string;
      descendantMarker?: string;
      fencePhase?: 'reserved' | 'effects' | 'committed' | 'failed';
    } = {},
  ) {
    const tag = fence === 'active_recovery' ? 'rec' : fence === 'active_scale_down' ? 'down' : 'up';
    const teamName = newTeamName(tag);
    await reserveTeamInstance({ teamName, cwd: repoDir, instanceId: INSTANCE_ID });
    const start = currentProcessStartIdentity();
    const strict = currentStrictProcessStartIdentity();
    if (!start || !strict) throw new Error('fixture process identity unavailable');
    const owner = publishOwnerEpoch(repoDir, teamName, 1, {
      pid: 2_147_483_647,
      processStartedAt: bumpTicks(start),
      serviceOwnerStartedAt: bumpStrict(strict),
      nonce: 'dead-fence-owner',
    });
    const now = new Date().toISOString();
    const fenceFields = {
      state_revision: 2,
      pid: overrides.fencePid ?? owner.pid,
      process_started_at: overrides.fenceProcessStartedAt ?? owner.process_started_at,
      ...(overrides.descendantMarker ? { descendant_marker: overrides.descendantMarker } : {}),
      created_at: now,
      updated_at: now,
    };
    const active = fence === 'active_recovery'
      ? {
          active_recovery: {
            request_id: 'stale-request',
            recovery_id: 'stale-recovery',
            worker_name: 'worker-1',
            owner_epoch: overrides.recoveryOwnerEpoch ?? owner.epoch,
            owner_nonce: overrides.recoveryOwnerNonce ?? owner.nonce,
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
              phase: overrides.fencePhase ?? 'effects',
              ...fenceFields,
            },
          };
    const configPath = writeOwnerTeamConfig(teamName, owner, active);
    return { teamName, configPath };
  }

  it.skipIf(process.platform !== 'linux')(
    'keeps the scale-up fence while a killed scaling process leaves a surviving hook, then clears it',
    async () => {
      const token = `scale-up-${Date.now().toString(36)}-${teamSequence}`;
      const started = join(repoDir, `hook-started-${token}`);
      const finished = join(repoDir, `hook-finished-${token}`);
      const release = join(repoDir, `hook-release-${token}`);
      const hook = join(repoDir, '.git', 'hooks', 'post-checkout');
      writeFileSync(hook, [
        '#!/bin/sh',
        `printf 'started\\n' > '${started}'`,
        `i=0; while [ ! -f '${release}' ] && [ "$i" -lt 300 ]; do sleep 0.05; i=$((i + 1)); done`,
        `printf 'finished\\n' > '${finished}'`,
        'exit 0',
        '',
      ].join('\n'));
      chmodSync(hook, 0o755);
      const worktreePath = join(repoDir, 'scale-worktree');
      const scaleScript = join(repoDir, 'scale-up-child.cjs');
      writeFileSync(scaleScript, `
        require('node:child_process').execFileSync('git',
          ['worktree', 'add', '--detach', ${JSON.stringify(worktreePath)}, 'HEAD'],
          { cwd: ${JSON.stringify(repoDir)}, stdio: 'ignore' });
      `);
      const scale = spawn(process.execPath, [scaleScript], {
        env: { ...process.env, OMC_TEAM_SCALE_UP_OPERATION: token },
        stdio: 'ignore',
      });
      if (!scale.pid) throw new Error('scale process did not start');
      const scalePid = scale.pid;
      startedPids.push(scalePid);
      await waitFor(() => existsSync(started));
      const scaleStart = currentProcessStartIdentity(scalePid);
      if (!scaleStart) throw new Error('fixture process identity unavailable');
      const { teamName, configPath } = await seedDeadOwnerWithFence('active_scale_up', {
        fencePid: scalePid,
        fenceProcessStartedAt: scaleStart,
        descendantMarker: token,
      });
      try {
        const scaleExit = new Promise<void>(resolve => scale.once('exit', () => resolve()));
        process.kill(scalePid, 'SIGKILL');
        await scaleExit;
        await waitFor(() => isProcessIdentityDead({ pid: scalePid, process_started_at: scaleStart }));
        // The unkilled Git/hook descendants still carry the operation marker in their environment.
        expect(inspectScaleUpDescendants(token, scaleStart).status).toBe('alive');
        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        await expect(shutdownTeamV2(teamName, repoDir, {
          force: true,
          timeoutMs: 0,
          instanceId: INSTANCE_ID,
        })).rejects.toThrow(new RegExp(`shutdown_blocked:active_scale_up:stale-scale-up:scale_up_descendants_alive:`));
        const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        expect(persisted.lifecycle_state).toBe('active');
        expect(persisted.active_scale_up).toMatchObject({ operation_id: 'stale-scale-up', descendant_marker: token });

        writeFileSync(release, 'release\n');
        await waitFor(() => existsSync(finished));
        await waitFor(() => inspectScaleUpDescendants(token, scaleStart).status === 'stopped');
        await expect(shutdownTeamV2(teamName, repoDir, {
          force: true,
          timeoutMs: 0,
          instanceId: INSTANCE_ID,
        })).resolves.toEqual({ outcome: 'cleaned' });
        expect(existsSync(configPath)).toBe(false);
      } finally {
        const survivors = inspectScaleUpDescendants(token, scaleStart);
        if (survivors.status === 'alive') {
          for (const pid of survivors.pids) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // already gone
            }
          }
        }
      }
    },
    20_000,
  );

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

  it.each(['active_scale_up', 'active_scale_down'] as const)(
    'blocks shutdown and keeps a live separate %s process record',
    async (kind) => {
      const child = spawnLiveProcess();
      const childPid = child.pid!;
      const childStart = currentProcessStartIdentity(childPid);
      if (!childStart) throw new Error('fixture process identity unavailable');
      try {
        const { teamName, configPath } = await seedDeadOwnerWithFence(kind, {
          fencePid: childPid,
          fenceProcessStartedAt: childStart,
        });
        const operationId = kind === 'active_scale_up' ? 'stale-scale-up' : 'stale-scale-down';
        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        await expect(shutdownTeamV2(teamName, repoDir, {
          force: true,
          timeoutMs: 0,
          instanceId: INSTANCE_ID,
        })).rejects.toThrow(`shutdown_blocked:${kind}:${operationId}`);
        const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        expect(persisted.lifecycle_state).toBe('active');
        expect(persisted[kind]).toMatchObject({
          operation_id: operationId,
          pid: childPid,
          process_started_at: childStart,
        });
        expect(isProcessIdentityDead({ pid: childPid, process_started_at: childStart })).toBe(false);
        expect(() => process.kill(childPid, 0)).not.toThrow();
      } finally {
        await stopProcess(child);
      }
    },
    20_000,
  );

  it.each(['active_scale_up', 'active_scale_down'] as const)(
    'clears a %s record once its separate process has exited',
    async (kind) => {
      const child = spawnLiveProcess();
      const childPid = child.pid!;
      const childStart = currentProcessStartIdentity(childPid);
      if (!childStart) throw new Error('fixture process identity unavailable');
      const { teamName, configPath } = await seedDeadOwnerWithFence(kind, {
        fencePid: childPid,
        fenceProcessStartedAt: childStart,
      });
      await stopProcess(child);
      await waitFor(() => isProcessIdentityDead({ pid: childPid, process_started_at: childStart }));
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

  it.each([
    { label: 'another owner epoch', ownerEpoch: 2, ownerNonce: 'dead-fence-owner' },
    { label: 'another owner nonce', ownerEpoch: 1, ownerNonce: 'other-owner' },
  ])('keeps blocking shutdown for an active recovery owned by $label', async ({ ownerEpoch, ownerNonce }) => {
    const { teamName, configPath } = await seedDeadOwnerWithFence('active_recovery', {
      recoveryOwnerEpoch: ownerEpoch,
      recoveryOwnerNonce: ownerNonce,
    });
    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, {
      force: true,
      timeoutMs: 0,
      instanceId: INSTANCE_ID,
    })).rejects.toThrow('shutdown_blocked:active_recovery:stale-recovery');
    const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(persisted.lifecycle_state).toBe('active');
    expect(persisted.active_recovery).toMatchObject({ owner_epoch: ownerEpoch, owner_nonce: ownerNonce });
  }, 20_000);

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'shuts down a dead leader with a surviving child and a stale recovery record',
    async () => {
      const { leader, leaderPid, childPid } = await spawnDetachedLeaderWithChild();
      try {
        const teamName = newTeamName('leader-rec');
        const leaderStart = currentProcessStartIdentity(leaderPid);
        const leaderStrict = currentStrictProcessStartIdentity(leaderPid);
        if (!leaderStart || !leaderStrict) throw new Error('fixture process identity unavailable');
        await reserveTeamInstance({ teamName, cwd: repoDir, instanceId: INSTANCE_ID });
        const owner = publishOwnerEpoch(repoDir, teamName, 1, {
          pid: leaderPid,
          processStartedAt: leaderStart,
          serviceOwnerStartedAt: leaderStrict,
          nonce: 'dead-leader-owner',
        });
        const now = new Date().toISOString();
        const configPath = writeOwnerTeamConfig(teamName, owner, {
          active_recovery: {
            request_id: 'leader-request',
            recovery_id: 'leader-recovery',
            worker_name: 'worker-1',
            owner_epoch: owner.epoch,
            owner_nonce: owner.nonce,
            phase: 'reserved',
            state_revision: 2,
            created_at: now,
            updated_at: now,
          },
        });
        const leaderExit = new Promise<void>(resolve => leader.once('exit', () => resolve()));
        process.kill(leaderPid, 'SIGKILL');
        await leaderExit;
        await waitFor(() => isProcessIdentityDead(owner));
        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        await expect(shutdownTeamV2(teamName, repoDir, {
          force: true,
          timeoutMs: 0,
          instanceId: INSTANCE_ID,
        })).resolves.toEqual({ outcome: 'cleaned' });
        expect(existsSync(configPath)).toBe(false);
        await waitFor(() => {
          try {
            process.kill(childPid, 0);
            return false;
          } catch {
            return true;
          }
        });
      } finally {
        try {
          process.kill(leaderPid, 'SIGKILL');
        } catch {
          // already gone
        }
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    },
    20_000,
  );
});
