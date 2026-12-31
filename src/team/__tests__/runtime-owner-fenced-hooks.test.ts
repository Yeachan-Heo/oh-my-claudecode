// Regression: a detached owner's Git hook can leave the owner's session with setsid while keeping
// the runtime instance marker. Such a hook must fence cleanup until it exits or is killed.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup,
} from '../runtime-owner-process-tree.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxBootId, readLinuxProcStat } from '../scale-up-descendants.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const DEAD_OWNER_PID = 2_147_483_647;

const children: ChildProcess[] = [];
const dirs: string[] = [];

function track(child: ChildProcess): ChildProcess {
  children.push(child);
  if (!child.pid) throw new Error('process did not start');
  return child;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function startTicksForDeadOwner(): { processStartedAt: string; strictStartedAt: string } {
  const processStartedAt = currentProcessStartIdentity();
  const strictStartedAt = currentStrictProcessStartIdentity();
  if (!processStartedAt || !strictStartedAt) throw new Error('owner process identity unavailable');
  return { processStartedAt, strictStartedAt };
}

async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
  try {
    const stat = child.pid ? readLinuxProcStat(child.pid) : null;
    if (child.pid && stat && stat.pgid === child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  await exit;
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(killChild));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface HookFixture {
  child: ChildProcess;
  pid: number;
  exit: Promise<void>;
}

function spawnSetsidProcess(cwd: string, env: NodeJS.ProcessEnv, command: string[]): HookFixture {
  const child = track(spawn('setsid', command, { cwd, env, stdio: 'ignore' }));
  const pid = child.pid!;
  const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
  return { child, pid, exit };
}

function spawnSetsidHook(cwd: string, env: NodeJS.ProcessEnv, instanceId?: string, marker?: boolean): HookFixture {
  const hookEnv = { ...env };
  delete hookEnv[RESIDENT_RUNTIME_INSTANCE_ENV_KEY];
  if (marker !== false && instanceId !== undefined) hookEnv[RESIDENT_RUNTIME_INSTANCE_ENV_KEY] = instanceId;
  return spawnSetsidProcess(cwd, hookEnv, [process.execPath, '-e', 'setInterval(() => {}, 1000)']);
}

async function waitForSessionLeader(pid: number): Promise<void> {
  await waitFor(() => {
    const stat = readLinuxProcStat(pid);
    return stat !== null && stat.session === pid && stat.state !== 'Z' && stat.state !== 'X';
  });
}


async function waitForHookMarker(pid: number, instanceId: string): Promise<void> {
  await waitFor(() => {
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
        .includes(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`);
    } catch {
      return false;
    }
  });
}

interface ReplacementFixture {
  child: ChildProcess;
  pid: number;
  childPid: number;
}

async function spawnMarkedReplacement(cwd: string, instanceId: string): Promise<ReplacementFixture> {
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(String(child.pid) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const child = track(spawn(process.execPath, ['-e', script], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId },
  }));
  const pid = child.pid!;
  let output = '';
  const childPid = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('replacement did not report child')), 5_000);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      output += chunk;
      const match = /^(\d+)\s*\n/.exec(output);
      if (!match) return;
      clearTimeout(timer);
      resolve(Number(match[1]));
    });
  });
  await waitFor(() => {
    const stat = readLinuxProcStat(pid);
    const childStat = readLinuxProcStat(childPid);
    return stat !== null && stat.session === pid && childStat !== null
      && childStat.pgid === pid && childStat.session === pid;
  });
  return { child, pid, childPid };
}

describe.skipIf(process.platform !== 'linux')('fenced owner hooks that left the owner session', () => {
  it('blocks as stopped and is killed by forced termination only when marked for this instance', async () => {
    const root = tempDir('omc-fenced-hook-');
    const instanceId = 'fenced-instance-owner';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const hook = spawnSetsidHook(root, process.env, instanceId);
    await waitForSessionLeader(hook.pid);
    await waitFor(() => {
      try {
        return readFileSync(`/proc/${hook.pid}/environ`, 'utf8').split('\0')
          .includes(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`);
      } catch {
        return false;
      }
    });
    expect(readlinkSync(`/proc/${hook.pid}/cwd`)).toBe(realpathSync(root));

    const state = inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    );
    expect(state.status).not.toBe('stopped');
    expect(state).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([hook.pid]) });
    expect(isServiceOwnerGroupConfirmedStopped(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toBe(false);

    const result = await terminateServiceOwnerProcessGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
    );
    expect(result).toBe('terminated');
    await hook.exit;
    await waitFor(() => readLinuxProcStat(hook.pid) === null);
    expect(inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toEqual({ status: 'stopped' });
  }, 20_000);

  it('ignores another instance marker, no marker, and a cwd outside the team paths', async () => {
    const root = tempDir('omc-fenced-team-');
    const outside = tempDir('omc-fenced-outside-');
    const instanceId = 'fenced-instance-current';
    const otherInstanceId = 'fenced-instance-other';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();

    const control = spawnSetsidHook(root, process.env, instanceId);
    const otherMarker = spawnSetsidHook(root, process.env, otherInstanceId);
    const noMarker = spawnSetsidHook(root, process.env, undefined, false);
    const outsideCwd = spawnSetsidHook(outside, process.env, instanceId);
    for (const process of [control, otherMarker, noMarker, outsideCwd]) {
      await waitForSessionLeader(process.pid);
    }

    // Positive control: without it the negative cases above would pass an unfenced scan.
    const blocked = inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    );
    expect(blocked).toMatchObject({
      status: 'ours-running',
      pids: expect.arrayContaining([control.pid]),
    });
    const blockedPids = 'pids' in blocked ? blocked.pids ?? [] : [];
    expect(blockedPids).not.toContain(otherMarker.pid);
    expect(blockedPids).not.toContain(noMarker.pid);
    expect(blockedPids).not.toContain(outsideCwd.pid);

    await killChild(control.child);
    await waitFor(() => inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    ).status === 'stopped');
    expect(isServiceOwnerGroupConfirmedStopped(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toBe(true);
    await expect(terminateServiceOwnerProcessGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
    )).resolves.toBe('already-dead');
    for (const process of [otherMarker, noMarker, outsideCwd]) {
      expect(readLinuxProcStat(process.pid)).not.toBeNull();
    }
  }, 20_000);

  it('blocks on and kills a marked Git hook that changed directory outside the team paths', async () => {
    const root = tempDir('omc-fenced-chdir-hook-');
    const outside = tempDir('omc-fenced-chdir-outside-');
    const instanceId = 'fenced-chdir-outside';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const hookPidFile = join(root, 'hook.pid');
    const hookScript = join(root, 'hook.py');
    writeFileSync(hookScript, `
import os, time
os.chdir(${JSON.stringify(realpathSync(outside))})
with open(${JSON.stringify(hookPidFile)}, 'w') as handle:
    handle.write(str(os.getpid()))
while True:
    time.sleep(1)
`);
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId };
    delete env.GIT_PREFIX;
    const git = (...args: string[]) => execFileSync(
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'pipe' },
    );
    git('init');
    git('commit', '--allow-empty', '-m', 'base');
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nsetsid python3 '${hookScript}' </dev/null >/dev/null 2>&1 &\n`);
    chmodSync(hook, 0o755);
    let hookPid = 0;
    try {
      git('checkout', '-b', 'next');
      await waitFor(() => {
        try {
          const pid = Number(readFileSync(hookPidFile, 'utf8').trim());
          if (!(pid > 0)) return false;
          const stat = readLinuxProcStat(pid);
          if (!stat || stat.state === 'Z' || stat.state === 'X') return false;
          if (readlinkSync(`/proc/${pid}/cwd`) !== realpathSync(outside)) return false;
          hookPid = pid;
          return true;
        } catch {
          return false;
        }
      });
      const environment = readFileSync(`/proc/${hookPid}/environ`, 'utf8').split('\0');
      expect(environment).toContain(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`);
      expect(environment.some((entry) => entry.startsWith('GIT_PREFIX='))).toBe(true);
      expect(readlinkSync(`/proc/${hookPid}/cwd`)).toBe(realpathSync(outside));
      const inspect = () => inspectServiceOwnerGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      );
      const terminate = () => terminateServiceOwnerProcessGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
      );
      expect(inspect()).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([hookPid]) });
      expect(isServiceOwnerGroupConfirmedStopped(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      )).toBe(false);
      await expect(terminate()).resolves.toBe('terminated');
      await waitFor(() => readLinuxProcStat(hookPid) === null);
      await waitFor(() => inspect().status === 'stopped');
    } finally {
      try {
        if (hookPid > 0) process.kill(-hookPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }, 20_000);

  it('does not block on or kill a marked daemon that is an ancestor of a terminal process', async () => {
    const root = tempDir('omc-fenced-daemon-');
    const instanceId = 'fenced-instance-daemon';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const terminalPidFile = join(root, 'terminal.pid');
    const daemonScript = `
      const { spawn } = require('node:child_process');
      spawn('script', ['-qec', 'echo $$ > ${terminalPidFile}; exec sleep 60', '/dev/null'], {
        stdio: 'ignore', env: process.env,
      });
      setInterval(() => {}, 1000);
    `;
    const daemonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId,
    };
    // The owner starts this daemon itself, even if the test suite runs inside a Git hook.
    delete daemonEnv.GIT_PREFIX;
    const daemon = spawnSetsidProcess(
      root, daemonEnv, [process.execPath, '-e', daemonScript],
    );
    await waitForSessionLeader(daemon.pid);
    let terminalPid = 0;
    await waitFor(() => {
      try {
        terminalPid = Number(readFileSync(terminalPidFile, 'utf8').trim());
      } catch {
        return false;
      }
      const stat = terminalPid > 0 ? readLinuxProcStat(terminalPid) : null;
      return stat !== null && stat.tty !== 0 && stat.state !== 'Z' && stat.state !== 'X';
    });

    const control = spawnSetsidHook(root, process.env, instanceId);
    await waitForSessionLeader(control.pid);

    const state = inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    );
    expect(state).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([control.pid]) });
    const pids = 'pids' in state ? state.pids ?? [] : [];
    expect(pids).not.toContain(daemon.pid);

    await killChild(control.child);
    await waitFor(() => inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    ).status === 'stopped');
    await expect(terminateServiceOwnerProcessGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
    )).resolves.toBe('already-dead');
    expect(readLinuxProcStat(daemon.pid)).not.toBeNull();
    expect(readLinuxProcStat(daemon.pid)?.state).not.toMatch(/^[ZX]$/);
    expect(() => process.kill(daemon.pid, 0)).not.toThrow();
    expect(readLinuxProcStat(terminalPid)?.tty).not.toBe(0);
  }, 20_000);

  it('blocks on a Git hook that runs a command in a terminal, ends other hooks, and never kills it', async () => {
    const root = tempDir('omc-fenced-pty-hook-');
    const instanceId = 'fenced-instance-pty-hook';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const hookPidFile = join(root, 'hook.pid');
    const terminalPidFile = join(root, 'terminal.pid');
    const hookScript = join(root, 'hook.cjs');
    writeFileSync(hookScript, `
      const { spawn } = require('node:child_process');
      require('node:fs').writeFileSync(${JSON.stringify(hookPidFile)}, String(process.pid));
      spawn('script', ['-qec', 'echo $$ > ${terminalPidFile}; exec sleep 60', '/dev/null'], { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    `);
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId };
    delete env.GIT_PREFIX;
    const git = (...args: string[]) => execFileSync(
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'ignore' },
    );
    git('init');
    git('commit', '--allow-empty', '-m', 'base');
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nsetsid '${process.execPath}' '${hookScript}' </dev/null >/dev/null 2>&1 &\n`);
    chmodSync(hook, 0o755);
    git('checkout', '-b', 'next');
    const readPid = (file: string): number => {
      try {
        return Number(readFileSync(file, 'utf8').trim());
      } catch {
        return 0;
      }
    };
    await waitFor(() => readPid(hookPidFile) > 0);
    const hookPid = readPid(hookPidFile);
    try {
      await waitFor(() => {
        const terminalPid = readPid(terminalPidFile);
        const stat = terminalPid > 0 ? readLinuxProcStat(terminalPid) : null;
        return stat !== null && stat.tty !== 0;
      });
      const inspect = () => inspectServiceOwnerGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      );
      const terminate = () => terminateServiceOwnerProcessGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
      );
      expect(inspect().status).toBe('unknown');

      const other = spawnSetsidHook(root, env, instanceId);
      await waitForSessionLeader(other.pid);
      await waitForHookMarker(other.pid, instanceId);
      expect(inspect()).toMatchObject({ status: 'ours-running', pids: [other.pid] });
      await expect(terminate()).resolves.toBe('unknown');
      await other.exit;
      expect(readLinuxProcStat(hookPid)?.state).not.toMatch(/^[ZX]$/);

      process.kill(-hookPid, 'SIGKILL');
      await waitFor(() => inspect().status === 'stopped');
      await expect(terminate()).resolves.toBe('already-dead');
    } finally {
      try {
        process.kill(-hookPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }, 20_000);

  it('keeps a marked Git hook inconclusive when it acquires its own controlling terminal', async () => {
    const root = tempDir('omc-fenced-self-tty-hook-');
    const instanceId = 'fenced-instance-self-tty';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const hookPidFile = join(root, 'hook.pid');
    const hookScript = join(root, 'hook.py');
    writeFileSync(hookScript, `
import fcntl, os, pty, termios, time
os.setsid()
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
with open(${JSON.stringify(hookPidFile)}, 'w') as handle:
    handle.write(str(os.getpid()))
while True:
    time.sleep(1)
`);
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId };
    delete env.GIT_PREFIX;
    const git = (...args: string[]) => execFileSync(
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'ignore' },
    );
    git('init');
    git('commit', '--allow-empty', '-m', 'base');
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nexec python3 '${hookScript}'\n`);
    chmodSync(hook, 0o755);
    const gitChild = track(spawn('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-b', 'next'], {
      cwd: root, env, stdio: 'ignore',
    }));
    let hookPid = 0;
    try {
      await waitFor(() => {
        try {
          const pid = Number(readFileSync(hookPidFile, 'utf8').trim());
          if (!(pid > 0)) return false;
          const stat = readLinuxProcStat(pid);
          if (!stat || stat.tty === 0) return false;
          hookPid = pid;
          return true;
        } catch {
          return false;
        }
      });
      expect(readFileSync(`/proc/${hookPid}/environ`, 'utf8').split('\0')
        .some((entry) => entry.startsWith('GIT_PREFIX='))).toBe(true);
      const inspect = () => inspectServiceOwnerGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      );
      const terminate = () => terminateServiceOwnerProcessGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
      );
      expect(inspect().status).toBe('unknown');
      await expect(terminate()).resolves.toBe('unknown');
      expect(readLinuxProcStat(hookPid)?.state).not.toMatch(/^[ZX]$/);

      process.kill(-hookPid, 'SIGKILL');
      await waitFor(() => inspect().status === 'stopped');
      await expect(terminate()).resolves.toBe('already-dead');
    } finally {
      try {
        if (hookPid > 0) process.kill(-hookPid, 'SIGKILL');
      } catch {
        // already gone
      }
      await Promise.race([
        gitChild.exitCode !== null || gitChild.signalCode !== null
          ? Promise.resolve()
          : new Promise<void>(resolve => gitChild.once('exit', () => resolve())),
        new Promise<void>(resolve => setTimeout(resolve, 2_000)),
      ]);
    }
  }, 20_000);

  it('finds and kills a surviving marked hook when the owner PID was reused, leaving the replacement group alive', async () => {
    const root = tempDir('omc-reused-owner-hook-');
    const instanceId = 'reused-owner-hook';
    const bootId = readLinuxBootId();
    if (!bootId) throw new Error('linux boot id unavailable');
    const hook = spawnSetsidHook(root, process.env, instanceId);
    await waitForSessionLeader(hook.pid);
    await waitForHookMarker(hook.pid, instanceId);
    const replacement = await spawnMarkedReplacement(root, instanceId);

    const processStartedAt = 'linux:1';
    const strictStartedAt = `linux:${bootId}:1`;
    const state = inspectServiceOwnerGroup(
      replacement.pid, processStartedAt, strictStartedAt, [root], instanceId,
    );
    expect(state).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([hook.pid]) });
    const pids = 'pids' in state ? state.pids ?? [] : [];
    expect(pids).not.toContain(replacement.pid);
    expect(pids).not.toContain(replacement.childPid);
    expect(isServiceOwnerGroupConfirmedStopped(
      replacement.pid, processStartedAt, strictStartedAt, [root], instanceId,
    )).toBe(false);

    await expect(terminateServiceOwnerProcessGroup(
      replacement.pid, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
    )).resolves.toBe('terminated');
    await hook.exit;
    await waitFor(() => readLinuxProcStat(hook.pid) === null);
    expect(readLinuxProcStat(replacement.pid)?.state).not.toMatch(/^[ZX]$/);
    expect(readLinuxProcStat(replacement.childPid)?.state).not.toMatch(/^[ZX]$/);
    expect(() => process.kill(replacement.pid, 0)).not.toThrow();
    expect(() => process.kill(replacement.childPid, 0)).not.toThrow();
    expect(inspectServiceOwnerGroup(
      replacement.pid, processStartedAt, strictStartedAt, [root], instanceId,
    )).toEqual({ status: 'stopped' });
  }, 20_000);

  it('scans for surviving marked hooks when the owner PID was reused without a strict identity', async () => {
    const root = tempDir('omc-reused-owner-nostrict-');
    const instanceId = 'reused-owner-nostrict';
    const hook = spawnSetsidHook(root, process.env, instanceId);
    await waitForSessionLeader(hook.pid);
    await waitForHookMarker(hook.pid, instanceId);
    const replacement = await spawnMarkedReplacement(root, instanceId);

    const processStartedAt = 'linux:1';
    const state = inspectServiceOwnerGroup(
      replacement.pid, processStartedAt, undefined, [root], instanceId,
    );
    expect(state).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([hook.pid]) });
    const pids = 'pids' in state ? state.pids ?? [] : [];
    expect(pids).not.toContain(replacement.pid);
    expect(pids).not.toContain(replacement.childPid);

    await expect(terminateServiceOwnerProcessGroup(
      replacement.pid, processStartedAt, undefined, 5_000, [root], instanceId,
    )).resolves.toBe('terminated');
    await hook.exit;
    await waitFor(() => readLinuxProcStat(hook.pid) === null);
    expect(() => process.kill(replacement.pid, 0)).not.toThrow();
    expect(() => process.kill(replacement.childPid, 0)).not.toThrow();
    expect(inspectServiceOwnerGroup(
      replacement.pid, processStartedAt, undefined, [root], instanceId,
    )).toEqual({ status: 'stopped' });
  }, 20_000);

  it('reports stopped for a reused owner PID with no surviving marked hook and leaves the replacement alive', async () => {
    const root = tempDir('omc-reused-owner-clean-');
    const instanceId = 'reused-owner-clean';
    const bootId = readLinuxBootId();
    if (!bootId) throw new Error('linux boot id unavailable');
    const replacement = await spawnMarkedReplacement(root, instanceId);

    const processStartedAt = 'linux:1';
    const strictStartedAt = `linux:${bootId}:1`;
    expect(inspectServiceOwnerGroup(
      replacement.pid, processStartedAt, strictStartedAt, [root], instanceId,
    )).toEqual({ status: 'stopped' });
    await expect(terminateServiceOwnerProcessGroup(
      replacement.pid, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
    )).resolves.toBe('already-dead');
    expect(() => process.kill(replacement.pid, 0)).not.toThrow();
    expect(() => process.kill(replacement.childPid, 0)).not.toThrow();
  }, 20_000);

  it('scans for marked hooks when the owner PID was reused by this process', async () => {
    const root = tempDir('omc-reused-self-hook-');
    const instanceId = 'reused-self-hook';
    const bootId = readLinuxBootId();
    if (!bootId) throw new Error('linux boot id unavailable');
    const hook = spawnSetsidHook(root, process.env, instanceId);
    await waitForSessionLeader(hook.pid);
    await waitForHookMarker(hook.pid, instanceId);

    const state = inspectServiceOwnerGroup(
      process.pid, 'linux:1', `linux:${bootId}:1`, [root], instanceId,
    );
    expect(state).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([hook.pid]) });
    const pids = 'pids' in state ? state.pids ?? [] : [];
    expect(pids).not.toContain(process.pid);
  }, 20_000);
});
