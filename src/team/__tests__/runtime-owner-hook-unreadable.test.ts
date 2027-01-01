import { randomUUID } from 'node:crypto';
// Regression: unreadable /proc entries of a fenced-hook candidate must stay inconclusive instead of
// proving it unrelated. Only a vanished process, another user's process, or a permanently denied
// (EACCES/EPERM) process that nothing ties to the team may be skipped.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  environOnce: new Set<number>(),
  environAlways: new Set<number>(),
  environDenied: new Set<number>(),
  otherUser: new Set<number>(),
  cwdOnce: new Set<number>(),
  cwdDenied: new Set<number>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realReadFileSync = actual.readFileSync;
  const realReadlinkSync = actual.readlinkSync;
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      const match = /^\/proc\/(\d+)\/environ$/.exec(String(args[0]));
      if (match) {
        const pid = Number(match[1]);
        if (fault.environOnce.delete(pid)) {
          throw Object.assign(new Error('EIO: simulated /proc environ read failure'), { code: 'EIO' });
        }
        if (fault.environAlways.has(pid)) {
          throw Object.assign(new Error('EIO: simulated /proc environ read failure'), { code: 'EIO' });
        }
        if (fault.environDenied.has(pid)) {
          throw Object.assign(new Error('EACCES: simulated denied /proc environ read'), { code: 'EACCES' });
        }
      }
      const status = /^\/proc\/(\d+)\/status$/.exec(String(args[0]));
      if (status && fault.otherUser.has(Number(status[1]))) return 'Uid:\t4294967294\t4294967294\t4294967294\t4294967294\n';
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
    readlinkSync: ((...args: Parameters<typeof realReadlinkSync>) => {
      const match = /^\/proc\/(\d+)\/cwd$/.exec(String(args[0]));
      if (match) {
        const pid = Number(match[1]);
        if (fault.cwdOnce.delete(pid)) {
          throw Object.assign(new Error('EIO: simulated /proc cwd read failure'), { code: 'EIO' });
        }
        if (fault.cwdDenied.has(pid)) {
          throw Object.assign(new Error('EACCES: simulated denied /proc cwd read'), { code: 'EACCES' });
        }
      }
      return realReadlinkSync(...args);
    }) as typeof realReadlinkSync,
  };
});

import {
  inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup,
} from '../runtime-owner-process-tree.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxBootId, readLinuxProcStat } from '../scale-up-descendants.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

/** Test files run at the same time: with a shared ID, one would find and end the hooks of the other. */
const INSTANCE_ID = `outside-instance-${randomUUID()}`;

const DEAD_OWNER_PID = 2_147_483_647;

const children: ChildProcess[] = [];
const dirs: string[] = [];
const hiddenPids: number[] = [];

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
  for (const pid of hiddenPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It has ended.
    }
  }
  fault.environOnce.clear();
  fault.environAlways.clear();
  fault.environDenied.clear();
  fault.otherUser.clear();
  fault.cwdOnce.clear();
  fault.cwdDenied.clear();
  await Promise.all(children.splice(0).map(killChild));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function startTicksForDeadOwner(): { processStartedAt: string; strictStartedAt: string } {
  const processStartedAt = currentProcessStartIdentity();
  const strictStartedAt = currentStrictProcessStartIdentity();
  if (!processStartedAt || !strictStartedAt) throw new Error('owner process identity unavailable');
  return { processStartedAt, strictStartedAt };
}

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

function spawnSetsidHook(cwd: string, instanceId: string): HookFixture {
  const hookEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId };
  return spawnSetsidProcess(cwd, hookEnv, [process.execPath, '-e', 'setInterval(() => {}, 1000)']);
}

async function waitForSessionAndMarker(pid: number, instanceId: string): Promise<void> {
  await waitFor(() => {
    const stat = readLinuxProcStat(pid);
    if (!stat || stat.state === 'Z' || stat.state === 'X') return false;
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
        .includes(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`);
    } catch {
      return false;
    }
  });
}

describe.skipIf(process.platform !== 'linux')('unreadable /proc entries of fenced hook candidates', () => {
  it('finds and kills a marked hook after one EIO reading its environment', async () => {
    const root = tempDir('omc-hook-env-once-');
    const instanceId = 'hook-env-once';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const hook = spawnSetsidHook(root, instanceId);
    await waitForSessionAndMarker(hook.pid, instanceId);
    expect(readlinkSync(`/proc/${hook.pid}/cwd`)).toBe(realpathSync(root));

    fault.environOnce.add(hook.pid);
    const state = inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    );
    expect(state).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([hook.pid]) });
    expect(isServiceOwnerGroupConfirmedStopped(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toBe(false);

    await expect(terminateServiceOwnerProcessGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
    )).resolves.toBe('terminated');
    await waitFor(() => readLinuxProcStat(hook.pid) === null);
  }, 20_000);

  it('returns unknown, never stopped, when a marked hook environment stays unreadable', async () => {
    const root = tempDir('omc-hook-env-always-');
    const instanceId = 'hook-env-always';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const hook = spawnSetsidHook(root, instanceId);
    await waitForSessionAndMarker(hook.pid, instanceId);

    fault.environAlways.add(hook.pid);
    expect(inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toMatchObject({ status: 'unknown' });
    expect(isServiceOwnerGroupConfirmedStopped(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toBe(false);
    await expect(terminateServiceOwnerProcessGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, 1_000, [root], instanceId,
    )).resolves.toBe('unknown');
    expect(readLinuxProcStat(hook.pid)?.state).not.toMatch(/^[ZX]$/);
  }, 20_000);

  it('retries a marked hook whose cwd read fails transiently with EIO', async () => {
    const root = tempDir('omc-hook-cwd-once-');
    const instanceId = 'hook-cwd-once';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const hook = spawnSetsidHook(root, instanceId);
    await waitForSessionAndMarker(hook.pid, instanceId);

    fault.cwdOnce.add(hook.pid);
    expect(inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toMatchObject({ status: 'ours-running', pids: expect.arrayContaining([hook.pid]) });
  }, 20_000);

  it('does not block shutdown on an unrelated process whose cwd is permanently denied', async () => {
    const root = tempDir('omc-unrelated-denied-');
    const instanceId = 'unrelated-denied';
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const unrelatedEnv = { ...process.env };
    delete unrelatedEnv[RESIDENT_RUNTIME_INSTANCE_ENV_KEY];
    const unrelated = spawnSetsidProcess(
      root, unrelatedEnv, [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    );
    await waitFor(() => {
      const stat = readLinuxProcStat(unrelated.pid);
      return stat !== null && stat.session === unrelated.pid && stat.state !== 'Z' && stat.state !== 'X';
    });
    // Simulate a non-dumpable process of this user that is not tied to the team: its cwd and
    // environment are denied by the kernel, and it carries no marker once the environment is denied.
    fault.cwdDenied.add(unrelated.pid);
    fault.environDenied.add(unrelated.pid);

    expect(inspectServiceOwnerGroup(
      DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
    )).toEqual({ status: 'stopped' });
  }, 20_000);

  it.each(['unreadable', 'empty'])('handles a terminal process in a team path whose environment is %s', async (kind) => {
    const root = tempDir('omc-terminal-environ-');
    const instanceId = `terminal-environ-${kind}`;
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const env = { ...process.env };
    delete env[RESIDENT_RUNTIME_INSTANCE_ENV_KEY];
    const pidFile = join(root, 'terminal.pid');
    track(spawn('script', ['-qec', `echo $$ > ${pidFile}; exec env -i ${process.execPath} -e 'setInterval(() => {}, 1000)'`, '/dev/null'], {
      cwd: root, env, stdio: 'ignore',
    }));
    let pid = 0;
    await waitFor(() => {
      try {
        pid = Number(readFileSync(pidFile, 'utf8').trim());
        return pid > 0 && readLinuxProcStat(pid)?.tty !== 0
          && readFileSync(`/proc/${pid}/cmdline`, 'utf8').startsWith(process.execPath);
      } catch {
        return false;
      }
    });
    expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).toBe('');
    if (kind === 'unreadable') fault.environAlways.add(pid);

    if (kind === 'unreadable') {
      expect(inspectServiceOwnerGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      )).toMatchObject({ status: 'unknown' });
      expect(isServiceOwnerGroupConfirmedStopped(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      )).toBe(false);
    } else {
      expect(inspectServiceOwnerGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      )).toEqual({ status: 'stopped' });
    }
    expect(readLinuxProcStat(pid)?.state).not.toMatch(/^[ZX]$/);
  }, 20_000);

  it('keeps a marked Git hook with its own controlling terminal unknown after one EIO on its environment', async () => {
    const root = tempDir('omc-hook-env-eio-pty-');
    const instanceId = 'hook-env-eio-pty';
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
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'pipe' },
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
      const environment = readFileSync(`/proc/${hookPid}/environ`, 'utf8').split('\0');
      expect(environment).toContain(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`);
      expect(environment.some((entry) => entry.startsWith('GIT_PREFIX='))).toBe(true);
      const inspect = () => inspectServiceOwnerGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      );
      const terminate = () => terminateServiceOwnerProcessGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
      );
      expect(inspect()).toMatchObject({ status: 'unknown' });

      fault.environOnce.add(hookPid);
      expect(inspect()).toMatchObject({ status: 'unknown' });
      expect(readLinuxProcStat(hookPid)?.state).not.toMatch(/^[ZX]$/);

      fault.environOnce.add(hookPid);
      await expect(terminate()).resolves.toBe('unknown');
      expect(readLinuxProcStat(hookPid)?.state).not.toMatch(/^[ZX]$/);
      expect(inspect()).toMatchObject({ status: 'unknown' });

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

  it('keeps a marked Git hook with its own controlling terminal unknown when only its cwd read is denied', async () => {
    const root = tempDir('omc-hook-cwd-denied-pty-');
    const instanceId = 'hook-cwd-denied-pty';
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
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'pipe' },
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
      const environment = readFileSync(`/proc/${hookPid}/environ`, 'utf8').split('\0');
      expect(environment).toContain(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`);
      expect(environment.some((entry) => entry.startsWith('GIT_PREFIX='))).toBe(true);
      const inspect = () => inspectServiceOwnerGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], instanceId,
      );
      const terminate = () => terminateServiceOwnerProcessGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, 5_000, [root], instanceId,
      );
      expect(inspect()).toMatchObject({ status: 'unknown' });

      fault.cwdDenied.add(hookPid);
      expect(inspect()).toMatchObject({ status: 'unknown' });
      await expect(terminate()).resolves.toBe('unknown');
      expect(readLinuxProcStat(hookPid)?.state).not.toMatch(/^[ZX]$/);
      expect(inspect()).toMatchObject({ status: 'unknown' });

      fault.cwdDenied.delete(hookPid);
      expect(inspect()).toMatchObject({ status: 'unknown' });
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

  /** Start `git checkout`, in a shell that owns the session if `owned`, and wait until its hook has left and hidden itself. */
  // A process that really hides (PR_SET_DUMPABLE=0) also looks unreadable to the test files that run at the same time.
  async function startHiddenHook(kind: string, terminal: boolean, owned = false, inTeam = false) {
    const root = tempDir('omc-hidden-root-');
    const outside = inTeam ? root : tempDir('omc-hidden-outside-');
    const pidFile = join(outside, 'pid');
    const program = [
      'import fcntl, os, pty, termios, time',
      'os.setsid()',
      ...(terminal ? ['master, slave = pty.openpty()', 'fcntl.ioctl(slave, termios.TIOCSCTTY, 0)'] : []),
      `os.chdir(${JSON.stringify(outside)})`,
      `with open(${JSON.stringify(pidFile)}, 'w') as handle:`,
      '    handle.write(str(os.getpid()))',
      'while True:',
      '    time.sleep(1)',
      '',
    ].join('\n');
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
    delete env.GIT_PREFIX;
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    for (const args of [['init'], ['commit', '--allow-empty', '-m', 'base']]) execFileSync('git', [...identity, ...args], { cwd: root, env, stdio: 'ignore' });
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    if (kind === 'hook') writeFileSync(hook, `#!/usr/bin/env python3\n${program}`);
    else {
      writeFileSync(join(root, 'helper.py'), program);
      writeFileSync(hook, `#!/bin/sh\nexec python3 '${join(root, 'helper.py')}'\n`);
    }
    chmodSync(hook, 0o755);
    const gitChild = track(owned
      ? spawn('sh', ['-c', 'git checkout -b next; sleep 60'], { cwd: root, env, stdio: 'ignore', detached: true })
      : spawn('git', [...identity, 'checkout', '-b', 'next'], { cwd: root, env, stdio: 'ignore' }));
    const gitEnded = new Promise((done) => gitChild.once('exit', done));
    let pid = 0;
    await waitFor(() => {
      try {
        pid = Number(readFileSync(pidFile, 'utf8'));
      } catch {
        return false;
      }
      return pid > 0;
    });
    hiddenPids.push(pid);
    expect(readLinuxProcStat(pid)?.tty !== 0).toBe(terminal);
    fault.environDenied.add(pid);
    fault.cwdDenied.add(pid);
    return { root, pid, gitChild, gitEnded };
  }

  it.each([
    ['is the hook file, also after Git has ended', 'hook', false],
    ['is a program that the hook became, while Git waits for it', 'helper', false],
    ['is the hook file with its own terminal, also after Git has ended', 'hook', true],
    ['is a program with its own terminal that the hook became, while Git waits for it', 'helper', true],
  ])('waits for a process that hides its directory and environment and %s', async (_name, kind, terminal) => {
    const { root, pid, gitChild, gitEnded } = await startHiddenHook(kind, terminal);
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const inspect = () => inspectServiceOwnerGroup(DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], INSTANCE_ID);
    const waits = async (): Promise<void> => {
      expect(inspect().status).toBe('unknown');
      await expect(terminateServiceOwnerProcessGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, 1_000, [root], INSTANCE_ID,
      )).resolves.toBe('unknown');
      expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
    };

    await waits();
    expect(gitChild.exitCode).toBeNull();
    if (kind === 'hook') {
      gitChild.kill('SIGKILL');
      await gitEnded;
      await waits();
    }
    process.kill(pid, 'SIGKILL');
    await gitEnded;
    await waitFor(() => inspect().status === 'stopped');
  }, 30_000);

  it.each([
    ['', 'readable'],
    [', also when one read of the environment of Git fails', 'failed once'],
    [', also when Git hides its environment too', 'denied'],
  ])('does not end a live owner while its Git waits for a hidden program that the hook became%s', async (_name, gitEnvironment) => {
    const { root, pid, gitChild: owner, gitEnded: ownerEnded } = await startHiddenHook('helper', false, true);
    const ticks = readLinuxProcStat(owner.pid!)!.startTicks;
    const terminate = (deadlineMs: number) => terminateServiceOwnerProcessGroup(
      owner.pid!, `linux:${ticks}`, `linux:${readLinuxBootId()}:${ticks}`, deadlineMs, [root], INSTANCE_ID,
    );

    const gitPid = readLinuxProcStat(pid)!.ppid;
    if (gitEnvironment === 'failed once') fault.environOnce.add(gitPid);
    if (gitEnvironment === 'denied') fault.environDenied.add(gitPid);
    await expect(terminate(500)).resolves.toBe('unknown');
    expect(fault.environOnce.size).toBe(0);
    expect(owner.signalCode).toBeNull();
    expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);

    process.kill(pid, 'SIGKILL');
    // While many other processes start and exit, the last scan can stay `unknown` although the owner was ended.
    expect(['terminated', 'unknown']).toContain(await terminate(5_000));
    await ownerEnded;
  }, 30_000);

  it.each([
    ['whose directory and environment are denied', false, ['cwd', 'environ']],
    ['whose environment is denied, in a team path', true, ['environ']],
    ['that is readable, in a team path, also after Git has ended', true, []],
  ])('waits for a process of another user that a hook became, %s', async (_name, inTeam, denied) => {
    const { root, pid, gitChild, gitEnded } = await startHiddenHook('helper', false, false, inTeam);
    fault.otherUser.add(pid);
    if (!denied.includes('cwd')) fault.cwdDenied.delete(pid);
    if (!denied.includes('environ')) fault.environDenied.delete(pid);
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const inspect = () => inspectServiceOwnerGroup(DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], INSTANCE_ID).status;
    const waits = async (): Promise<void> => {
      expect(inspect()).toBe('unknown');
      await expect(terminateServiceOwnerProcessGroup(
        DEAD_OWNER_PID, processStartedAt, strictStartedAt, 1_000, [root], INSTANCE_ID,
      )).resolves.toBe('unknown');
      expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
    };

    await waits();
    expect([gitChild.exitCode, gitChild.signalCode]).toEqual([null, null]);
    if (denied.length === 0) {
      gitChild.kill('SIGKILL');
      await gitEnded;
      await waits();
    }
    process.kill(pid, 'SIGKILL');
    await gitEnded;
    await waitFor(() => inspect() === 'stopped');
  }, 30_000);

  it('skips a hidden program below a hidden Git process of another user', async () => {
    const { root, pid, gitChild } = await startHiddenHook('helper', false);
    const { processStartedAt, strictStartedAt } = startTicksForDeadOwner();
    const inspect = () => inspectServiceOwnerGroup(DEAD_OWNER_PID, processStartedAt, strictStartedAt, [root], INSTANCE_ID).status;
    expect(readLinuxProcStat(pid)!.ppid).toBe(gitChild.pid);
    fault.environDenied.add(gitChild.pid!);
    fault.cwdDenied.add(gitChild.pid!);
    expect(inspect()).toBe('unknown');
    fault.otherUser.add(gitChild.pid!);
    await waitFor(() => inspect() === 'stopped');
  }, 20_000);
});
