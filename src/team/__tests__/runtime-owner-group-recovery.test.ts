import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync as createTempDir,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestOwnerShutdown, retireServiceOwnerGroupUnderLock } from '../runtime-owner-shutdown.js';
import { inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { readLinuxProcStat } from '../scale-up-descendants.js';
import {
  createRecoveryOwnerClient,
} from '../runtime-owner-client.js';
import { canonicalRecoveryPayloadHash, reserveRecoveryRequest } from '../recovery-request-store.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  isProcessIdentityDead,
  isValidProcessStartIdentity,
  publishOwnerEpoch,
} from '../team-owner-epoch.js';

const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const TEAM = 'owner-group-recovery-team';

let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
});

function mkdtempSync(prefix: string): string {
  const root = createTempDir(prefix);
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
  return root;
}

function seedInstanceReservation(cwd: string, teamName = TEAM): void {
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
}

function seedServiceTeam(cwd: string, teamName = TEAM, owner?: Record<string, unknown>): void {
  seedInstanceReservation(cwd, teamName);
  const now = new Date().toISOString();
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  const manifestPath = absPath(cwd, TeamPaths.manifest(teamName));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    name: teamName,
    instance_id: INSTANCE_ID,
    task: 'owner group recovery',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 0,
    max_workers: 20,
    workers: [],
    created_at: now,
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    state_revision: 1,
    lifecycle_state: 'active',
    ...(owner ? { runtime_owner_epoch: owner } : {}),
    service_descriptor: {
      schema_version: 1,
      service_generation: 1,
      service_attempt_id: 'launch',
      workspace_root: cwd,
      leader_branch: 'feature',
      auto_merge_enabled: true,
      cadence_policy: 'worker-auto-commit-v1',
    },
  }));
  writeFileSync(manifestPath, JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID }));
}

function writeOwnerIntoConfig(cwd: string, teamName: string, owner: unknown): void {
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(configPath, JSON.stringify({ ...persisted, runtime_owner_epoch: owner }));
}

function buildDeadIdentity(format: (value: string) => string): string {
  const current = currentProcessStartIdentity();
  if (!current) throw new Error('fixture process identity unavailable');
  const dead = format(current);
  if (!isValidProcessStartIdentity(dead) || isProcessIdentityDead({ pid: 2_147_483_647, process_started_at: dead }) !== true) {
    throw new Error(`fixture dead identity invalid: ${dead}`);
  }
  return dead;
}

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
  return `${identity}-different`;
}

function bumpStrict(identity: string): string {
  const linux = /^linux:([^:]+):(\d+)$/.exec(identity);
  if (linux) return `linux:${linux[1]}:${Number(linux[2]) + 1}`;
  return bumpTicks(identity);
}

function spawnLiveChild(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (!child.pid) throw new Error('child process did not start');
  return child;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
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

async function spawnOrphanGroupMember(): Promise<{ leaderPid: number; memberPid: number; cleanup: () => Promise<void> }> {
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(String(child.pid));
    child.unref();
    setTimeout(() => process.exit(0), 50);
  `;
  const leader = spawn(process.execPath, ['-e', script], {
    detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (!leader.pid) throw new Error('detached leader did not start');
  const leaderPid = leader.pid;
  let output = '';
  leader.stdout?.setEncoding('utf8');
  leader.stdout?.on('data', chunk => { output += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    leader.once('error', reject);
    leader.once('exit', () => resolve());
  });
  const memberPid = Number(output.trim());
  if (!Number.isInteger(memberPid) || memberPid <= 0) {
    try { process.kill(-leaderPid, 'SIGKILL'); } catch { /* best effort */ }
    throw new Error(`orphan group member pid missing: ${output}`);
  }
  return {
    leaderPid,
    memberPid,
    cleanup: async () => {
      try { process.kill(memberPid, 'SIGKILL'); } catch { /* already gone */ }
      try { process.kill(-leaderPid, 'SIGKILL'); } catch { /* already gone */ }
      await new Promise(resolve => setTimeout(resolve, 25));
    },
  };
}



async function waitForCondition(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function spawnOrphanSessionMember(): Promise<{
  leaderPid: number;
  memberPid: number;
  leaderStart: string;
  leaderStrict: string;
  cleanup: () => Promise<void>;
}> {
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn('python3', ['-c', 'import os, time; os.setpgrp(); time.sleep(60)'], { stdio: 'ignore' });
    process.stdout.write(String(child.pid));
    child.unref();
    setInterval(() => {}, 1000);
  `;
  const leader = spawn(process.execPath, ['-e', script], {
    detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (!leader.pid) throw new Error('detached session leader did not start');
  const leaderPid = leader.pid;
  let output = '';
  leader.stdout?.setEncoding('utf8');
  leader.stdout?.on('data', chunk => { output += String(chunk); });
  await waitForCondition(() => /^\d+$/.test(output.trim()), 5_000);
  const memberPid = Number(output.trim());
  if (!Number.isInteger(memberPid) || memberPid <= 0) {
    leader.kill('SIGKILL');
    throw new Error(`session member pid missing: ${output}`);
  }
  try {
    await waitForCondition(() => {
      const stat = readLinuxProcStat(memberPid);
      return stat !== null && stat.pgid === memberPid && stat.session === leaderPid
        && stat.state !== 'Z' && stat.state !== 'X';
    }, 5_000);
    const leaderStart = currentProcessStartIdentity(leaderPid);
    const leaderStrict = currentStrictProcessStartIdentity(leaderPid);
    if (!leaderStart || !leaderStrict) throw new Error('fixture leader identity unavailable');
    const exited = new Promise<void>(resolve => leader.once('exit', () => resolve()));
    leader.kill('SIGKILL');
    await exited;
    await waitForCondition(() => {
      try {
        process.kill(leaderPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 5_000);
    return {
      leaderPid,
      memberPid,
      leaderStart,
      leaderStrict,
      cleanup: async () => {
        try { process.kill(memberPid, 'SIGKILL'); } catch { /* already gone */ }
        try { process.kill(-leaderPid, 'SIGKILL'); } catch { /* already gone */ }
        await new Promise(resolve => setTimeout(resolve, 25));
      },
    };
  } catch (error) {
    try { process.kill(memberPid, 'SIGKILL'); } catch { /* best effort */ }
    try { leader.kill('SIGKILL'); } catch { /* best effort */ }
    throw error;
  }
}

async function spawnRuntimeOwner(cwd: string, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const scriptPath = join(cwd, 'recovery-successor.cjs');
  writeFileSync(scriptPath, 'setInterval(() => {}, 1000);\n', 'utf8');
  const child = spawn(process.execPath, [scriptPath], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
  if (!child.pid) throw new Error('runtime owner did not start');
  return child;
}

function installFakeWindowsPowerShell(
  table: string,
  options: { afterTermination?: string; killExit?: number; expectedTargetCount?: number } = {},
): () => void {
  const dir = createTempDir(join(tmpdir(), 'omc-fake-powershell-'));
  const tablePath = join(dir, 'table.txt');
  writeFileSync(tablePath, table, 'utf8');
  let script = '#!/bin/sh\ncase "$*" in\n  *Add-Type*)\n';
  if (options.expectedTargetCount !== undefined) {
    script += `    count=$(printf '%s\\n' "$*" | grep -c 'pscustomobject.*Id =' || true)\n    if [ "$count" -ne ${options.expectedTargetCount} ]; then exit 98; fi\n`;
  }
  script += '    case "$*" in *",)"*) exit 99 ;; esac\n';
  if (options.afterTermination !== undefined) {
    const afterPath = join(dir, 'after.txt');
    writeFileSync(afterPath, options.afterTermination, 'utf8');
    script += `    cat '${afterPath}' > '${tablePath}'\n`;
  }
  script += `    exit ${options.killExit ?? 0}\n    ;;\n  *Win32_Process*)\n    cat '${tablePath}'\n    ;;\n  *)\n    printf '%s\\n' '638000000000000000'\n    ;;\nesac\n`;
  writeFileSync(join(dir, 'powershell'), script, { mode: 0o755 });
  writeFileSync(join(dir, 'powershell.exe'), script, { mode: 0o755 });
  const previousPath = process.env.PATH ?? '';
  process.env.PATH = `${dir}${delimiter}${previousPath}`;
  return () => {
    if (previousPath === '') delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  };
}

describe('service owner group classification and recovery', () => {
  const dirs: string[] = [];
  const children: ChildProcess[] = [];
  const memberCleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const stop of memberCleanups.splice(0)) await stop();
    for (const child of children.splice(0)) await stopChild(child);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'treats a reused PID as stopped, sends no signal, and allows cleanup',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-reused-pid-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const child = spawnLiveChild();
      children.push(child);
      const liveStart = currentProcessStartIdentity(child.pid!);
      const liveStrict = currentStrictProcessStartIdentity(child.pid!);
      if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: child.pid!,
        processStartedAt: bumpTicks(liveStart),
        serviceOwnerStartedAt: bumpStrict(liveStrict),
        nonce: 'reused-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      expect(isServiceOwnerGroupConfirmedStopped(child.pid!, owner.process_started_at, owner.service_owner_started_at)).toBe(true);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
        .resolves.toEqual({ outcome: 'cleaned' });
      expect(retryLocally).toHaveBeenCalledTimes(1);
      expect(() => process.kill(child.pid!, 0)).not.toThrow();
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    ['a recovery successor', { OMC_RECOVERY_OWNER_INPUT: JSON.stringify({ instanceId: INSTANCE_ID }) }, true],
    ['a runtime started by the MCP server', { OMC_TEAM_RUNTIME_INSTANCE_ID: INSTANCE_ID }, true],
    ['a runtime of another instance', { OMC_TEAM_RUNTIME_INSTANCE_ID: '00000000-0000-4000-8000-000000000000' }, false],
  ])(
    'retires a Linux owner only when its launch names this instance: %s',
    async (_name, env, retired) => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-recovery-successor-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const child = await spawnRuntimeOwner(cwd, env);
      children.push(child);
      const liveStart = currentProcessStartIdentity(child.pid!);
      const liveStrict = currentStrictProcessStartIdentity(child.pid!);
      if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: child.pid!,
        processStartedAt: liveStart,
        serviceOwnerStartedAt: liveStrict,
        nonce: 'recovery-successor-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retirement = retireServiceOwnerGroupUnderLock(binding, owner, false);
      if (retired) await expect(retirement).resolves.toBe(true);
      else await expect(retirement).rejects.toThrow('runtime_owner_fence_lost');
      expect(isProcessIdentityDead(owner)).toBe(retired);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'treats a different boot id in the strict identity as stopped and sends no signal',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-different-boot-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const child = spawnLiveChild();
      children.push(child);
      const liveStart = currentProcessStartIdentity(child.pid!);
      const liveStrict = currentStrictProcessStartIdentity(child.pid!);
      if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
      const otherBootStrict = liveStrict.replace(
        /^linux:([^:]+):/,
        'linux:00000000-0000-0000-0000-000000000000:',
      );
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: child.pid!,
        processStartedAt: bumpTicks(liveStart),
        serviceOwnerStartedAt: otherBootStrict,
        nonce: 'other-boot-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      expect(isServiceOwnerGroupConfirmedStopped(child.pid!, owner.process_started_at, owner.service_owner_started_at)).toBe(true);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
        .resolves.toEqual({ outcome: 'cleaned' });
      expect(retryLocally).toHaveBeenCalledTimes(1);
      expect(() => process.kill(child.pid!, 0)).not.toThrow();
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'refuses unproven group members with their pids and sends no signal when strict identity is missing',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-missing-strict-members-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const group = await spawnOrphanGroupMember();
      memberCleanups.push(group.cleanup);
      const start = buildDeadIdentity(identity => bumpTicks(identity));
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: group.leaderPid,
        processStartedAt: start,
        nonce: 'unproven-group-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      expect(isServiceOwnerGroupConfirmedStopped(group.leaderPid, start)).toBe(false);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
        .rejects.toThrow(new RegExp(`runtime_owner_group_unverified:pids=.*${group.memberPid}`));
      expect(retryLocally).not.toHaveBeenCalled();
      expect(() => process.kill(group.memberPid, 0)).not.toThrow();
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'finds and kills a member of a Linux owner session that left its process group',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-session-member-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const session = await spawnOrphanSessionMember();
      memberCleanups.push(session.cleanup);
      expect(inspectServiceOwnerGroup(session.leaderPid, session.leaderStart, session.leaderStrict)).toEqual({
        status: 'ours-running', pids: [session.memberPid], leaderAlive: false,
      });
      expect(isServiceOwnerGroupConfirmedStopped(
        session.leaderPid, session.leaderStart, session.leaderStrict,
      )).toBe(false);
      await expect(terminateServiceOwnerProcessGroup(
        session.leaderPid, session.leaderStart, session.leaderStrict, 5_000,
      )).resolves.toBe('terminated');
      expect(['Z', 'X', undefined]).toContain(readLinuxProcStat(session.memberPid)?.state);
      expect(isServiceOwnerGroupConfirmedStopped(
        session.leaderPid, session.leaderStart, session.leaderStrict,
      )).toBe(true);
    },
    20_000,
  );

  it('classifies a positively dead owner as stopped on mocked win32 without process-group data', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const realWin32 = process.platform === 'win32';
    const restorePowerShell = realWin32
      ? () => undefined
      : installFakeWindowsPowerShell('1|0|1|System|\n');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, 'win32:999999')).toBe(true);
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'cannot tell whether a child left with the PID of a gone Windows owner is its own',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483646|2147483647|2000|git.exe|git status',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'unknown', pids: [2_147_483_646],
        });
        expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, 'win32:1000', 'win32:1000')).toBe(false);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when a mocked Windows owner descendant cannot be read',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483646|2147483647||git.exe|git status',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'unknown', pids: [2_147_483_646],
        });
        expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, 'win32:1000', 'win32:1000')).toBe(false);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'ignores children of the process that reused a Windows owner PID but not older ones',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483647|1|5000|new-owner.exe|',
        '2147483646|2147483647|2000|git.exe|old child',
        '2147483645|2147483647|6000|newchild.exe|new child',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'unknown', pids: [2_147_483_646],
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'includes creation-bound Windows descendants while the owner is alive',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483647|1|1000|owner.exe|',
        '2147483646|2147483647|2000|git.exe|git status',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'ours-running', pids: [2_147_483_646, 2_147_483_647], leaderAlive: true,
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'refuses to report stopped when a team-tied Windows hook grandchild outlives its parent',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483640|2147483641|2000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'unknown', pids: [2_147_483_640],
        });
        expect(isServiceOwnerGroupConfirmedStopped(
          2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'],
        )).toBe(false);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'refuses to report stopped when a team-tied Windows orphan parent PID was replaced by a newer process',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483641|1|3000|git.exe|reused parent',
        '2147483640|2147483641|2000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'unknown', pids: [2_147_483_640],
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'ignores a Windows orphan that cannot be tied to the team',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483640|2147483641|2000|svchost.exe|C:\\Windows\\System32\\svchost.exe',
        '2147483642|2147483643|2000|sh.exe|sh -c echo unrelated',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'stopped',
        });
        expect(isServiceOwnerGroupConfirmedStopped(
          2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'],
        )).toBe(true);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'names a child left with the PID of a dead Windows owner instead of terminating it',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-win32-owner-tree-'));
      dirs.push(cwd);
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell(
        ['1|0|1|System|', '2147483646|2147483647|2000|git.exe|git status'].join('\n') + '\n',
        { afterTermination: '1|0|1|System|\n', expectedTargetCount: 1 },
      );
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        seedServiceTeam(cwd);
        const owner = publishOwnerEpoch(cwd, TEAM, 1, {
          pid: 2_147_483_647,
          processStartedAt: 'win32:1000',
          serviceOwnerStartedAt: 'win32:1000',
          nonce: 'win32-owner',
        });
        writeOwnerIntoConfig(cwd, TEAM, owner);
        const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
        const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
        await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
          .rejects.toThrow(/runtime_owner_group_unverified:pids=.*2147483646/);
        expect(retryLocally).not.toHaveBeenCalled();
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'emits object targets for a mocked Windows owner and its two descendants',
    async () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483647|1|1000|owner.exe|',
        '2147483646|2147483647|2000|git.exe|git status',
        '2147483645|2147483647|3000|sh.exe|git hook',
      ].join('\n') + '\n', { afterTermination: '1|0|1|System|\n', expectedTargetCount: 3 });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 10_000))
          .resolves.toBe('terminated');
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'refuses local cleanup with the tied Windows orphan pid without terminating it',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-win32-owner-orphan-'));
      dirs.push(cwd);
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell(
        [
          '1|0|1|System|',
          `2147483640|2147483641|2000|sh.exe|sh -c hook ${cwd}/.git/hooks/post-checkout`,
        ].join('\n') + '\n',
        { killExit: 6 },
      );
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        seedServiceTeam(cwd);
        const owner = publishOwnerEpoch(cwd, TEAM, 1, {
          pid: 2_147_483_647,
          processStartedAt: 'win32:1000',
          serviceOwnerStartedAt: 'win32:1000',
          nonce: 'win32-owner-orphan',
        });
        writeOwnerIntoConfig(cwd, TEAM, owner);
        const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
        const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
        await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
          .rejects.toThrow(/runtime_owner_group_unverified:pids=.*2147483640/);
        expect(retryLocally).not.toHaveBeenCalled();
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'still allows cleanup when the only Windows orphan is unrelated to the team',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-win32-unrelated-orphan-'));
      dirs.push(cwd);
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell(
        [
          '1|0|1|System|',
          '2147483640|2147483641|2000|svchost.exe|C:\\Windows\\System32\\svchost.exe',
        ].join('\n') + '\n',
      );
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        seedServiceTeam(cwd);
        const owner = publishOwnerEpoch(cwd, TEAM, 1, {
          pid: 2_147_483_647,
          processStartedAt: 'win32:1000',
          serviceOwnerStartedAt: 'win32:1000',
          nonce: 'win32-owner-unrelated',
        });
        writeOwnerIntoConfig(cwd, TEAM, owner);
        const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
        const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
        await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
          .resolves.toEqual({ outcome: 'cleaned' });
        expect(retryLocally).toHaveBeenCalledTimes(1);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );


  it.skipIf(process.platform === 'win32')(
    'does not report a Windows owner tree as terminated when that cannot be verified',
    async () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        '2147483647|1|1000|owner.exe|',
        '2147483646|2147483647|2000|git.exe|git status',
      ].join('\n') + '\n', { killExit: 6 });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 10_000))
          .resolves.toBe('unknown');
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it('unblocks persistent recovery admission when a dead owner PID was reused', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-recovery-reused-'));
    dirs.push(cwd);
    seedServiceTeam(cwd);
    const child = spawnLiveChild();
    children.push(child);
    const liveStart = currentProcessStartIdentity(child.pid!);
    const liveStrict = currentStrictProcessStartIdentity(child.pid!);
    if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
    publishOwnerEpoch(cwd, TEAM, 1, {
      pid: child.pid!,
      processStartedAt: bumpTicks(liveStart),
      serviceOwnerStartedAt: bumpStrict(liveStrict),
      nonce: 'reused-recovery-owner',
    });
    const requestId = `reused-recovery-${randomUUID()}`;
    const recoveryId = `reused-recovery-id-${randomUUID()}`;
    const payload = {
      operation: 'recover-worker' as const,
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName: TEAM,
      workerName: 'worker-1',
      instanceId: INSTANCE_ID,
    };
    reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
    const intentPath = absPath(cwd, TeamPaths.recoveryIntent(TEAM, recoveryId));
    mkdirSync(join(intentPath, '..'), { recursive: true });
    writeFileSync(intentPath, JSON.stringify({
      schema_version: 1,
      kind: 'recover-worker',
      request_id: requestId,
      recovery_id: recoveryId,
      operation: payload.operation,
      workspace_hash: payload.workspaceHash,
      payload_hash: canonicalRecoveryPayloadHash(payload),
      team_name: TEAM,
      worker_name: 'worker-1',
      instance_id: INSTANCE_ID,
      created_at: new Date().toISOString(),
    }));
    const bootstrapOwner = vi.fn(async () => false);
    const client = createRecoveryOwnerClient(vi.fn(), {
      persistentOwnerBootstrap: true,
      minTimeoutMs: 100,
      maxTimeoutMs: 100,
      pollIntervalMs: 10,
      bootstrapOwner,
    });
    await client.recoverDeadWorker({
      teamName: TEAM,
      cwd,
      workerName: 'worker-1',
      requestId,
      instanceId: INSTANCE_ID,
      timeoutMs: 100,
    });
    expect(bootstrapOwner).toHaveBeenCalledTimes(1);
  });
});
