import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const treeMocks = vi.hoisted(() => ({
  group: null as unknown,
  descendants: null as unknown,
  terminateResult: 'terminated' as 'terminated' | 'already-dead' | 'unknown' | 'deadline-exceeded',
}));

vi.mock('../runtime-owner-process-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime-owner-process-tree.js')>();
  return {
    ...actual,
    inspectServiceOwnerGroup: (...args: Parameters<typeof actual.inspectServiceOwnerGroup>) => {
      if (treeMocks.group !== null) return treeMocks.group as ReturnType<typeof actual.inspectServiceOwnerGroup>;
      return actual.inspectServiceOwnerGroup(...args);
    },
    terminateServiceOwnerProcessGroup: async (...args: Parameters<typeof actual.terminateServiceOwnerProcessGroup>) => {
      if (treeMocks.group !== null) return treeMocks.terminateResult;
      return actual.terminateServiceOwnerProcessGroup(...args);
    },
  };
});

vi.mock('../scale-up-descendants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../scale-up-descendants.js')>();
  return {
    ...actual,
    inspectScaleUpDescendants: (...args: Parameters<typeof actual.inspectScaleUpDescendants>) => {
      if (treeMocks.descendants !== null) return treeMocks.descendants as ReturnType<typeof actual.inspectScaleUpDescendants>;
      return actual.inspectScaleUpDescendants(...args);
    },
  };
});

import { decideDeadOwnerActiveFences, requestOwnerShutdown, retireServiceOwnerGroupUnderLock } from '../runtime-owner-shutdown.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  publishOwnerEpoch,
} from '../team-owner-epoch.js';

const children: ChildProcess[] = [];
const tempDirs: string[] = [];
const INSTANCE_ID = '55555555-5555-4555-8555-555555555555';

function bumpTicks(identity: string): string {
  const linux = /^linux:(\d+)$/.exec(identity);
  return linux ? `linux:${Number(linux[1]) + 1}` : `${identity}-other`;
}

function bumpStrict(identity: string): string {
  const linux = /^linux:([^:]+):(\d+)$/.exec(identity);
  return linux ? `linux:${linux[1]}:${Number(linux[2]) + 1}` : bumpTicks(identity);
}

function seedTeam(cwd: string, teamName: string, owner: unknown, active: Record<string, unknown> = {}): void {
  const binding = createTeamInstanceBinding({ teamName, cwd, instanceId: INSTANCE_ID });
  const reservationPath = absPath(cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, teamName));
  mkdirSync(join(reservationPath, '..'), { recursive: true });
  const now = new Date().toISOString();
  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture process identity unavailable');
  writeFileSync(reservationPath, JSON.stringify({
    schema_version: 1,
    kind: 'team-instance-reservation',
    instance_id: binding.instance_id,
    team_name: binding.team_name,
    cwd: binding.cwd,
    workspace_hash: binding.workspace_hash,
    state_root: binding.state_root,
    phase: 'active',
    owner: { pid: process.pid, process_started_at: processStartedAt, nonce: 'fixture-owner' },
    reservation_path: reservationPath,
    lifecycle_lock_path: absPath(cwd, TeamPaths.recoveryLifecycleLock(binding.workspace_hash, teamName)),
    created_at: now,
    updated_at: now,
  }));
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  const manifestPath = absPath(cwd, TeamPaths.manifest(teamName));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    name: teamName,
    instance_id: INSTANCE_ID,
    task: 'scale-up fence shutdown',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 0,
    max_workers: 20,
    workers: [],
    created_at: now,
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    state_revision: 2,
    lifecycle_state: 'active',
    runtime_owner_epoch: owner,
    service_descriptor: {
      schema_version: 1,
      service_generation: 1,
      service_attempt_id: 'launch',
      workspace_root: cwd,
      leader_branch: 'feature',
      auto_merge_enabled: true,
      cadence_policy: 'worker-auto-commit-v1',
    },
    ...active,
  }));
  writeFileSync(manifestPath, JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID }));
}

function tempRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

function spawnLiveChild(env: NodeJS.ProcessEnv = {}): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
  if (!child.pid) throw new Error('child process did not start');
  children.push(child);
  return child;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // already gone
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function fence(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    operation_id: 'scale-up-op',
    phase: 'committed' as const,
    pid: 2_147_483_647,
    process_started_at: 'linux:1',
    descendant_marker: 'scale-up-marker',
    state_revision: 2,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function deadOwner(overrides: Record<string, unknown> = {}) {
  return {
    epoch: 1,
    nonce: 'owner-nonce',
    pid: 2_147_483_647,
    process_started_at: 'linux:1',
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('dead-owner scale-up fence decisions', () => {
  afterEach(async () => {
    treeMocks.group = null;
    treeMocks.descendants = null;
    for (const child of children.splice(0)) await stopChild(child);
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each(['darwin', 'win32'] as const)(
    'releases a committed scale-up fence whose process is gone on %s without a descendant check',
    (platform) => {
      const decisions = withPlatform(platform, () => decideDeadOwnerActiveFences(
        { active_recovery: undefined, active_scale_down: undefined, active_scale_up: fence() as never },
        deadOwner() as never,
      ));
      expect(decisions.release.active_scale_up).toBe(true);
      expect(decisions.block.active_scale_up).toBe(false);
    },
  );

  it.each(['darwin', 'win32'] as const)(
    'never blocks a committed scale-up fence while its process is recorded live on %s',
    (platform) => {
      const decisions = withPlatform(platform, () => decideDeadOwnerActiveFences(
        {
          active_recovery: undefined,
          active_scale_down: undefined,
          active_scale_up: fence({ pid: process.pid, process_started_at: 'invalid-for-platform' }) as never,
        },
        deadOwner() as never,
      ));
      expect(decisions.release.active_scale_up).toBe(false);
      expect(decisions.block.active_scale_up).toBe(false);
    },
  );

  it('keeps an unfinished scale-up blocked when descendants cannot be checked and names the force escape', () => {
    const decisions = withPlatform('darwin', () => decideDeadOwnerActiveFences(
      {
        active_recovery: undefined,
        active_scale_down: undefined,
        active_scale_up: fence({ phase: 'effects' }) as never,
      },
      deadOwner() as never,
    ));
    expect(decisions.block.active_scale_up).toBe(true);
    expect(decisions.release.active_scale_up).toBe(false);
    expect(decisions.detail?.active_scale_up).toContain('scale_up_descendants_unverified:scale_up_descendants_unverifiable:darwin');
    expect(decisions.detail?.active_scale_up).toMatch(/force_shutdown_releases/);
  });

  it.each([false, true])('keeps a record from a version without the marker blocked unless forced (force: %s)', (force) => {
    const decisions = decideDeadOwnerActiveFences(
      {
        active_recovery: undefined,
        active_scale_down: undefined,
        active_scale_up: fence({ phase: 'effects', descendant_marker: undefined }) as never,
      },
      deadOwner() as never,
      force,
    );
    expect(decisions.block.active_scale_up).toBe(!force);
    expect(decisions.release.active_scale_up).toBe(force);
    expect(decisions.detail?.active_scale_up).toBe(force
      ? undefined
      : 'scale_up_descendants_unverified:scale_up_descendant_marker_missing:force_shutdown_releases_fence');
  });

  it.skipIf(process.platform !== 'linux')(
    'releases an unfinished scale-up with unknown descendants only under explicit force',
    async () => {
      const child = spawnLiveChild();
      const start = currentProcessStartIdentity(child.pid);
      if (!start) throw new Error('fixture identity unavailable');
      const unforced = withPlatform('darwin', () => decideDeadOwnerActiveFences(
        {
          active_recovery: undefined,
          active_scale_down: undefined,
          active_scale_up: fence({ pid: child.pid, process_started_at: start, phase: 'effects' }) as never,
        },
        deadOwner({ pid: child.pid, process_started_at: start }) as never,
        false,
      ));
      expect(unforced.block.active_scale_up).toBe(true);
      expect(unforced.release.active_scale_up).toBe(false);
      const forced = withPlatform('darwin', () => decideDeadOwnerActiveFences(
        {
          active_recovery: undefined,
          active_scale_down: undefined,
          active_scale_up: fence({ pid: child.pid, process_started_at: start, phase: 'effects' }) as never,
        },
        deadOwner({ pid: child.pid, process_started_at: start }) as never,
        true,
      ));
      expect(forced.release.active_scale_up).toBe(true);
      expect(forced.block.active_scale_up).toBe(false);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'never releases a fence whose descendants are known alive even under force',
    async () => {
      const marker = `alive-marker-${Date.now()}`;
      const child = spawnLiveChild({ OMC_TEAM_SCALE_UP_OPERATION: marker });
      const deadline = Date.now() + 5_000;
      while (true) {
        const state = withPlatform('linux', () => decideDeadOwnerActiveFences(
          {
            active_recovery: undefined,
            active_scale_down: undefined,
            active_scale_up: fence({ phase: 'effects', descendant_marker: marker }) as never,
          },
          deadOwner() as never,
          true,
        ));
        if (state.detail?.active_scale_up?.includes(`scale_up_descendants_alive:${child.pid}`)) {
          expect(state.block.active_scale_up).toBe(true);
          expect(state.release.active_scale_up).toBe(false);
          break;
        }
        if (Date.now() >= deadline) throw new Error('descendant was not observed alive');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'treats a fence recorded before a reboot as stopped when its start identity proves the reboot',
    async () => {
      const child = spawnLiveChild();
      const strict = currentStrictProcessStartIdentity(child.pid);
      if (!strict) throw new Error('fixture strict identity unavailable');
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const otherBoot = strict.replace(bootId, '00000000-0000-0000-0000-000000000000');
      expect(otherBoot).not.toBe(strict);
      const decisions = decideDeadOwnerActiveFences(
        {
          active_recovery: undefined,
          active_scale_down: undefined,
          active_scale_up: fence({
            pid: child.pid,
            process_started_at: otherBoot,
            phase: 'effects',
          }) as never,
        },
        deadOwner({ pid: 2_147_483_647, process_started_at: 'linux:2' }) as never,
      );
      expect(decisions.release.active_scale_up).toBe(true);
      expect(decisions.block.active_scale_up).toBe(false);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'does not inspect descendants for a committed fence on Linux',
    async () => {
      const marker = `committed-marker-${Date.now()}`;
      const child = spawnLiveChild({ OMC_TEAM_SCALE_UP_OPERATION: marker });
      const decisions = decideDeadOwnerActiveFences(
        {
          active_recovery: undefined,
          active_scale_down: undefined,
          active_scale_up: fence({ phase: 'committed', descendant_marker: marker }) as never,
        },
        deadOwner() as never,
      );
      expect(decisions.release.active_scale_up).toBe(true);
      expect(decisions.block.active_scale_up).toBe(false);
      expect(decisions.detail).toBeUndefined();
      expect(child.pid).toBeGreaterThan(0);
    },
  );
});

describe('owner-group scale-up fence retirement', () => {
  afterEach(async () => {
    treeMocks.group = null;
    treeMocks.descendants = null;
    for (const child of children.splice(0)) await stopChild(child);
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'linux')(
    'retires a live owner group with a committed fence on Linux despite a long-lived marker process',
    async () => {
      const cwd = tempRepo('omc-owner-committed-');
      const teamName = 'owner-committed-team';
      const script = join(cwd, 'owner.cjs');
      writeFileSync(script, 'setInterval(() => {}, 1000);\n');
      const ownerChild = spawn(process.execPath, [script, '--service-owner', INSTANCE_ID], { stdio: 'ignore' });
      if (!ownerChild.pid) throw new Error('owner child did not start');
      children.push(ownerChild);
      const ownerStart = currentProcessStartIdentity(ownerChild.pid);
      const ownerStrict = currentStrictProcessStartIdentity(ownerChild.pid);
      if (!ownerStart || !ownerStrict) throw new Error('fixture owner identity unavailable');
      const owner = publishOwnerEpoch(cwd, teamName, 1, {
        pid: ownerChild.pid,
        processStartedAt: ownerStart,
        serviceOwnerStartedAt: ownerStrict,
        nonce: 'committed-owner',
      });
      const marker = `committed-live-marker-${Date.now()}`;
      spawnLiveChild({ OMC_TEAM_SCALE_UP_OPERATION: marker });
      seedTeam(cwd, teamName, owner, {
        active_scale_up: fence({ phase: 'committed', descendant_marker: marker }),
      });
      treeMocks.group = { status: 'ours-running', pids: [owner.pid], leaderAlive: true };
      const binding = createTeamInstanceBinding({ teamName, cwd, instanceId: INSTANCE_ID });
      await expect(retireServiceOwnerGroupUnderLock(binding, owner, false, false)).resolves.toBe(true);
      // On macOS/Windows the descendant token is unverifiable; committed still must not block.
      treeMocks.descendants = {
        status: 'unknown',
        reason: 'scale_up_descendants_unverifiable:darwin',
      };
      await expect(retireServiceOwnerGroupUnderLock(binding, owner, false, false)).resolves.toBe(true);
    },
  );

  it('keeps an owner-group retirement blocked for unknown descendants unless forced', async () => {
    const cwd = tempRepo('omc-owner-unknown-');
    const teamName = 'owner-unknown-team';
    const start = currentProcessStartIdentity();
    const strict = currentStrictProcessStartIdentity();
    if (!start || !strict) throw new Error('fixture identity unavailable');
    const owner = publishOwnerEpoch(cwd, teamName, 1, {
      pid: 2_147_483_647,
      processStartedAt: bumpTicks(start),
      serviceOwnerStartedAt: bumpStrict(strict),
      nonce: 'unknown-descendant-owner',
    });
    seedTeam(cwd, teamName, owner, {
      active_scale_up: fence({
        phase: 'effects',
        pid: owner.pid,
        process_started_at: owner.process_started_at,
        descendant_marker: 'unknown-marker',
      }),
    });
    treeMocks.group = { status: 'ours-running', pids: [owner.pid], leaderAlive: false };
    treeMocks.descendants = {
      status: 'unknown',
      reason: 'scale_up_descendants_unverifiable:darwin',
    };
    const binding = createTeamInstanceBinding({ teamName, cwd, instanceId: INSTANCE_ID });
    await expect(retireServiceOwnerGroupUnderLock(binding, owner, false, false)).rejects.toThrow(
      'shutdown_blocked:active_scale_up:scale-up-op:scale_up_descendants_unverified:scale_up_descendants_unverifiable:darwin:force_shutdown_releases_fence',
    );
    await expect(retireServiceOwnerGroupUnderLock(binding, owner, false, true)).resolves.toBe(true);
  });

  it('carries the forced shutdown option from the owner request path into the fence decision', async () => {
    const cwd = tempRepo('omc-owner-request-');
    const teamName = 'owner-request-team';
    const start = currentProcessStartIdentity();
    const strict = currentStrictProcessStartIdentity();
    if (!start || !strict) throw new Error('fixture identity unavailable');
    const owner = publishOwnerEpoch(cwd, teamName, 1, {
      pid: 2_147_483_647,
      processStartedAt: bumpTicks(start),
      serviceOwnerStartedAt: bumpStrict(strict),
      nonce: 'owner-request-force',
    });
    seedTeam(cwd, teamName, owner, {
      active_scale_up: fence({
        phase: 'effects',
        pid: owner.pid,
        process_started_at: owner.process_started_at,
        descendant_marker: 'request-marker',
      }),
    });
    treeMocks.group = { status: 'ours-running', pids: [owner.pid], leaderAlive: false };
    treeMocks.descendants = {
      status: 'unknown',
      reason: 'scale_up_descendants_unverifiable:darwin',
    };
    const binding = createTeamInstanceBinding({ teamName, cwd, instanceId: INSTANCE_ID });
    const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
    await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
      .resolves.toEqual({ outcome: 'cleaned' });
    expect(retryLocally).toHaveBeenCalledTimes(1);
  });
});
