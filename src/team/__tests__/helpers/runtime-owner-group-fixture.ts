import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync as createTempDir,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';

import { readLinuxProcStat } from '../../scale-up-descendants.js';
import { createTeamInstanceBinding } from '../../team-instance.js';
import { absPath, TeamPaths } from '../../state-paths.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  isProcessIdentityDead,
  isValidProcessStartIdentity,
} from '../../team-owner-epoch.js';

// Hooks are found by this ID among all processes, so test files that run at the same time must not share it.
export const INSTANCE_ID: string = randomUUID();
export const TEAM = 'owner-group-recovery-team';

export function installOwnerGroupEnvironmentHooks(): void {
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
}
export function mkdtempSync(prefix: string): string {
  const root = createTempDir(prefix);
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
  return root;
}

export function seedInstanceReservation(cwd: string, teamName = TEAM): void {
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

export function seedServiceTeam(cwd: string, teamName = TEAM, owner?: Record<string, unknown>): void {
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

export function writeOwnerIntoConfig(cwd: string, teamName: string, owner: unknown): void {
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(configPath, JSON.stringify({ ...persisted, runtime_owner_epoch: owner }));
}

export function buildDeadIdentity(format: (value: string) => string): string {
  const current = currentProcessStartIdentity();
  if (!current) throw new Error('fixture process identity unavailable');
  const dead = format(current);
  if (!isValidProcessStartIdentity(dead) || isProcessIdentityDead({ pid: 2_147_483_647, process_started_at: dead }) !== true) {
    throw new Error(`fixture dead identity invalid: ${dead}`);
  }
  return dead;
}

export function bumpTicks(identity: string): string {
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

export function bumpStrict(identity: string): string {
  const linux = /^linux:([^:]+):(\d+)$/.exec(identity);
  if (linux) return `linux:${linux[1]}:${Number(linux[2]) + 1}`;
  return bumpTicks(identity);
}

export function spawnLiveChild(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (!child.pid) throw new Error('child process did not start');
  return child;
}

export async function stopChild(child: ChildProcess | undefined): Promise<void> {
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

export async function spawnOrphanGroupMember(): Promise<{ leaderPid: number; memberPid: number; cleanup: () => Promise<void> }> {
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



export async function waitForCondition(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

export async function spawnOrphanSessionMember(): Promise<{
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

export async function spawnRuntimeOwner(cwd: string, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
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

export function installFakeWindowsPowerShell(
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


export interface OwnerGroupTestResources {
  dirs: string[];
  children: ChildProcess[];
  memberCleanups: Array<() => Promise<void>>;
}

export function useOwnerGroupResources(): OwnerGroupTestResources {
  const resources: OwnerGroupTestResources = { dirs: [], children: [], memberCleanups: [] };
  afterEach(async () => {
    for (const stop of resources.memberCleanups.splice(0)) await stop();
    for (const child of resources.children.splice(0)) await stopChild(child);
    for (const dir of resources.dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  return resources;
}

