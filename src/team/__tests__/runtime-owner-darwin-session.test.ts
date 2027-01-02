// A Git hook that called setpgid(0, 0) leaves the owner's process group but stays in its session; one that called setsid()
// leaves both. On Linux the macOS code runs with `ps` of Linux and a stand-in for the native addon; the macOS job in CI
// runs it with the real ones.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup,
} from '../runtime-owner-process-tree.js';
import { darwinHookDescendants, endVerifiedDarwinHooks, runningDarwinHooks } from '../runtime-owner-darwin-fenced-hooks.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY } from '../scale-up-descendants.js';
import { strictProcessStartIdentityForPlatform } from '../team-owner-epoch.js';
import { hasChildren, startOwnerWithMovingHook } from './helpers/moving-hook.js';

const native = vi.hoisted(() => ({
  isMac: process.platform === 'darwin',
  hasSession: true,
  hasEnvironment: true,
  hasCwd: true,
  hiddenEnvironments: new Set<number>(),
  unreadableCwds: new Set<number>(),
  unreadableStarts: new Set<number>(),
  unreadableCommands: new Set<number>(),
  otherUsers: new Set<number>(),
  /** So many lists have a process that ended right after it was listed, once this owner has ended. */
  exitsAfter: { owner: 0, lists: 0 },
}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    // Without root, no test can start a process of another user, so the list shows another one for it.
    spawnSync: ((...args: Parameters<typeof original.spawnSync>) => {
      const result = original.spawnSync(...args);
      if (args[0] === 'ps' && native.unreadableCommands.has(Number(args[1]?.[2]))) return { ...result, status: 1, stdout: '' };
      if (args[0] !== 'ps' || !String(args[1]).includes('uid=')) return result;
      const { owner, lists } = native.exitsAfter;
      if (lists > 0) {
        const rows = String(result.stdout).split('\n').map((line) => line.trim().split(/\s+/));
        if (rows.some((fields) => Number(fields[0]) === owner && !fields.some((field) => /^Z/.test(field)))) return result;
        native.exitsAfter.lists -= 1;
        const own = rows.find((fields) => Number(fields[0]) === process.pid)!;
        return { ...result, stdout: `${result.stdout}\n${['2147483646', ...own.slice(1)].join(' ')}\n` };
      }
      if (native.otherUsers.size === 0) return result;
      const stdout = String(result.stdout).split('\n').map((line) => {
        const fields = line.trim().split(/\s+/);
        return native.otherUsers.has(Number(fields[0])) ? [...fields.slice(0, 3), '4294967294', ...fields.slice(4)].join(' ') : line;
      }).join('\n');
      return { ...result, stdout };
    }) as typeof original.spawnSync,
  };
});
vi.mock('../../graph/runtime/native-contained-fs.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../graph/runtime/native-contained-fs.js')>();
  const realAddon = () => original.getNativeContainedFs();
  const linuxStartTime = (pid: number) => {
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ticks = Number(raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)[19]);
      if (!Number.isSafeInteger(ticks) || ticks < 0) return null;
      return { seconds: 1_700_000_000 + Math.floor(ticks / 1000), microseconds: (ticks % 1000) * 1000 + 1 };
    } catch {
      return null;
    }
  };
  const session = (pid: number): number | null => {
    if (native.isMac) return realAddon().processSession(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]);
    } catch {
      return null;
    }
  };
  const startTime = (pid: number) => (
    native.unreadableStarts.has(pid) ? null : native.isMac ? realAddon().processStartTime(pid) : linuxStartTime(pid)
  );
  const environment = (pid: number) => {
    // macOS hides the environment of a system binary only with System Integrity Protection, which the Macs in CI do not have.
    if (native.hiddenEnvironments.has(pid)) return 'unavailable' as const;
    if (native.isMac) return realAddon().processEnvironment(pid);
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter((entry) => entry.length > 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') return null;
      throw error;
    }
  };
  const cwd = (pid: number): string | null => {
    if (native.unreadableCwds.has(pid)) throw new Error('working directory cannot be read');
    if (native.isMac) return realAddon().processCwd(pid);
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') return null;
      throw error;
    }
  };
  return {
    ...original,
    getNativeContainedFs: () => ({
      // The functions of the addon are not enumerable, so a spread would leave them out.
      processStartTime: startTime,
      processSession: native.hasSession ? session : undefined,
      processEnvironment: native.hasEnvironment ? environment : undefined,
      processCwd: native.hasCwd ? cwd : undefined,
    }),
  };
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('a macOS owner whose hook left its process group', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let owner: ChildProcess | undefined;
  let hookPid = 0;
  const candidates: ChildProcess[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    Object.defineProperty(process, 'platform', platform);
    native.hasSession = true;
    native.hasEnvironment = true;
    native.hasCwd = true;
    native.hiddenEnvironments.clear();
    native.unreadableCwds.clear();
    native.unreadableStarts.clear();
    native.unreadableCommands.clear();
    native.otherUsers.clear();
    native.exitsAfter = { owner: 0, lists: 0 };
    for (const pid of [owner?.pid, hookPid]) if (pid && isAlive(pid)) process.kill(pid, 'SIGKILL');
    const children = candidates.splice(0);
    for (const child of children) {
      if (!child.pid) continue;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    }
    await Promise.all(children
      .filter((child) => child.exitCode === null && child.signalCode === null)
      .map((child) => once(child, 'exit')));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    owner = undefined;
    hookPid = 0;
  });

  function asDarwin(): void {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  }

  function tempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  function track(child: ChildProcess): ChildProcess {
    candidates.push(child);
    return child;
  }

  async function spawnReady(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
    const child = track(spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }));
    await once(child.stdout!, 'data');
    if (!child.pid) throw new Error('candidate did not start');
    return child;
  }

  const READY_SLEEP = 'console.log("ready"); setInterval(() => {}, 1000);';
  const markedEnv = (instanceId: string): NodeJS.ProcessEnv => ({
    ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId,
  });
  const unmarkedEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    delete env[RESIDENT_RUNTIME_INSTANCE_ENV_KEY];
    return env;
  };

  async function spawnNodeCandidate(cwd: string, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
    return spawnReady(process.execPath, ['-e', READY_SLEEP], cwd, env);
  }

  async function spawnHiddenShellCandidate(cwd: string): Promise<ChildProcess> {
    const child = await spawnReady('/bin/sh', ['-c', 'echo ready; while :; do sleep 1; done'], cwd, process.env);
    native.hiddenEnvironments.add(child.pid!);
    return child;
  }

  /** Starts an owner with the process group and session of the given hook; ends the owner if asked. */
  async function start(endOwner: boolean): Promise<{ pid: number; startedAt: string }> {
    owner = spawn(process.execPath, ['-e', `
      const hook = require('node:child_process').spawn('python3', ['-c',
        'import os, time; os.setpgid(0, 0); print(os.getpid(), flush=True); time.sleep(60)'], { stdio: ['ignore', 'pipe', 'ignore'] });
      hook.stdout.once('data', (data) => process.stdout.write(data));
      setInterval(() => {}, 1000);
    `], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const pid = owner.pid!;
    hookPid = Number(String((await once(owner.stdout!, 'data'))[0]).trim());
    expect(hookPid).toBeGreaterThan(1);
    asDarwin();
    const startedAt = strictProcessStartIdentityForPlatform(pid, 'darwin')!;
    expect(startedAt).toMatch(/^darwin:/);
    if (endOwner) {
      const exited = once(owner, 'exit');
      owner.kill('SIGKILL');
      await exited;
    }
    return { pid, startedAt };
  }

  async function startOwner(endOwner: boolean): Promise<{ pid: number; startedAt: string }> {
    owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const pid = owner.pid!;
    asDarwin();
    const startedAt = strictProcessStartIdentityForPlatform(pid, 'darwin')!;
    expect(startedAt).toMatch(/^darwin:/);
    if (endOwner) {
      const exited = once(owner, 'exit');
      owner.kill('SIGKILL');
      await exited;
    }
    return { pid, startedAt };
  }

  it('finds the hook after the owner ended', async () => {
    const { pid, startedAt } = await start(true);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'ours-running', pids: [hookPid], leaderAlive: false });
  });

  it.each([['a running owner', false], ['an owner that ended', true]])('ends the hook of %s before it reports the owner as stopped', async (_name, ended) => {
    const { pid, startedAt } = await start(ended);
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 10_000)).resolves.toBe('terminated');
    expect(isAlive(hookPid)).toBe(false);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'stopped' });
  });

  it('reports an owner as stopped once its hook has ended too', async () => {
    const { pid, startedAt } = await start(true);
    process.kill(hookPid, 'SIGKILL');
    await vi.waitFor(() => expect(isAlive(hookPid)).toBe(false), { timeout: 5_000 });
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'stopped' });
  });

  it('cannot tell without the session call of the native addon', async () => {
    const { pid, startedAt } = await start(true);
    native.hasSession = false;
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'unknown' });
  });

  it.each([
    ['no child', 'runs'], ['a child', 'runs'], ['a detached child', 'runs'], ['no child', 'has ended'], ['a detached child', 'has ended'],
    ['a detached child without the marker', 'runs'],
  ] as const)('ends a hook that moves out of the team paths while its owner and Git are ended, with %s, when the hook that started it %s', async (kind, hook) => {
    const root = tempDir('omc-darwin-moving-hook-');
    const env = markedEnv('darwin-moving-hook');
    delete env.GIT_PREFIX;
    const { owner: child, helperPid, childPid, hasMoved } = startOwnerWithMovingHook(root, tempDir('omc-darwin-moving-outside-'), env, kind, hook);
    owner = child;
    await vi.waitFor(() => expect(helperPid()).toBeGreaterThan(0), { timeout: 10_000 });
    hookPid = helperPid();
    if (hook === 'has ended') await vi.waitFor(() => expect(hasChildren(child.pid!)).toBe(false), { timeout: 10_000 });
    asDarwin();
    const startedAt = strictProcessStartIdentityForPlatform(child.pid!, 'darwin')!;
    await expect(terminateServiceOwnerProcessGroup(child.pid!, startedAt, startedAt, 10_000, [root], 'darwin-moving-hook')).resolves.toBe('terminated');
    try {
      await vi.waitFor(() => expect(isAlive(hookPid), `moved: ${hasMoved()}`).toBe(false), { timeout: 5_000 });
      if (childPid() > 0) await vi.waitFor(() => expect(isAlive(childPid())).toBe(false), { timeout: 5_000 });
    } finally {
      if (childPid() > 0 && isAlive(childPid())) process.kill(childPid(), 'SIGKILL');
    }
  }, 30_000);

  it('ends a hook found before that has cleared its marker', async () => {
    const hook = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: tempDir('omc-darwin-cleared-'), env: {}, detached: true, stdio: 'ignore' });
    candidates.push(hook);
    asDarwin();
    const startIdentity = strictProcessStartIdentityForPlatform(hook.pid!, 'darwin')!;
    const member = { pid: hook.pid!, session: hook.pid!, startTicks: 0, startIdentity, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=darwin-cleared`, startedByGit: true };
    expect(endVerifiedDarwinHooks([member])).toBe('killed');
    await vi.waitFor(() => expect(isAlive(hook.pid!)).toBe(false), { timeout: 5_000 });
  });

  it.each(['unreadableStarts', 'unreadableCommands'] as const)('does not take a hook found before for ended while macOS cannot read it: %s', async (unreadable) => {
    const hook = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: tempDir('omc-darwin-unread-'), env: {}, detached: true, stdio: 'ignore' });
    candidates.push(hook);
    asDarwin();
    const pid = hook.pid!;
    const member = { pid, session: pid, startTicks: 0, startIdentity: strictProcessStartIdentityForPlatform(pid, 'darwin')!, hookMarker: 'marker', startedByGit: true };
    native[unreadable].add(pid);
    expect(runningDarwinHooks([member])).toBe('unknown');
    expect(endVerifiedDarwinHooks([member])).toBe('unknown');
    if (unreadable === 'unreadableStarts') expect(() => darwinHookDescendants([member])).toThrow();
    native[unreadable].clear();
    expect(runningDarwinHooks([member])).toEqual({ toEnd: [member], held: [] });
    native[unreadable].add(pid);
    hook.kill('SIGKILL');
    await once(hook, 'exit');
    expect(runningDarwinHooks([member])).toEqual({ toEnd: [], held: [] });
  });

  it('knows a hook of a failed shutdown in the next one, also after it left the team paths', async () => {
    const root = tempDir('omc-darwin-retried-hook-');
    const env = markedEnv('darwin-retried-hook');
    delete env.GIT_PREFIX;
    const { owner: child, helperPid, hasMoved } = startOwnerWithMovingHook(root, tempDir('omc-darwin-retried-outside-'), env);
    owner = child;
    await vi.waitFor(() => expect(helperPid()).toBeGreaterThan(0), { timeout: 10_000 });
    hookPid = helperPid();
    asDarwin();
    const startedAt = strictProcessStartIdentityForPlatform(child.pid!, 'darwin')!;
    const kill = process.kill.bind(process);
    let refusals = 0;
    const refused = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal !== 0) {
        refusals += 1;
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      }
      return kill(pid, signal);
    });
    try {
      // Other processes that end during the first scan make it unknown before a signal is tried.
      await vi.waitFor(async () => {
        await expect(terminateServiceOwnerProcessGroup(child.pid!, startedAt, startedAt, 1_000, [root], 'darwin-retried-hook')).resolves.toBe('unknown');
        expect(refusals).toBeGreaterThan(0);
      }, { timeout: 15_000 });
    } finally {
      refused.mockRestore();
    }
    process.kill(-child.pid!, 'SIGKILL');
    await vi.waitFor(() => expect(hasMoved()).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(inspectServiceOwnerGroup(child.pid!, startedAt, startedAt, [root], 'darwin-retried-hook'))
      .toEqual({ status: 'ours-running', pids: [hookPid], leaderAlive: false }), { timeout: 10_000 });
    await vi.waitFor(async () => {
      await expect(terminateServiceOwnerProcessGroup(child.pid!, startedAt, startedAt, 10_000, [root], 'darwin-retried-hook')).resolves.toBe('terminated');
    }, { timeout: 15_000 });
    await vi.waitFor(() => expect(isAlive(hookPid)).toBe(false), { timeout: 5_000 });
  }, 60_000);

  it('ends an owner while other processes end during each of the first scans after it', async () => {
    const root = tempDir('omc-darwin-busy-');
    owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: root, env: markedEnv('darwin-busy'), detached: true, stdio: 'ignore' });
    const pid = owner.pid!;
    asDarwin();
    const startedAt = strictProcessStartIdentityForPlatform(pid, 'darwin')!;
    native.exitsAfter = { owner: pid, lists: 30 };
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 15_000, [root], 'darwin-busy')).resolves.toBe('terminated');
    expect(native.exitsAfter.lists).toBe(0);
  }, 30_000);

  it('does not end a hook found before if it has a terminal below it or is an agent by now', async () => {
    const root = tempDir('omc-darwin-verified-hook-');
    const env = markedEnv('darwin-verified-hook');
    const { server } = await spawnTerminalServer(root, env, false);
    symlinkSync(process.execPath, join(root, 'gpg-agent'));
    const agent = (await spawnReady(join(root, 'gpg-agent'), ['-e', READY_SLEEP], root, env)).pid!;
    asDarwin();
    const member = (pid: number) => ({
      pid, session: pid, startTicks: 0, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=darwin-verified-hook`, startedByGit: true,
      startIdentity: strictProcessStartIdentityForPlatform(pid, 'darwin')!,
    });
    expect(endVerifiedDarwinHooks([member(server)])).toBe('unknown');
    // A tmux server that the owner started itself can get its first terminal after the scan.
    expect(endVerifiedDarwinHooks([{ ...member(server), startedByGit: false }])).toBe('none');
    expect(endVerifiedDarwinHooks([member(agent)])).toBe('none');
    for (const pid of [server, agent]) expect(isAlive(pid)).toBe(true);
  }, 30_000);

  it('finds and ends a marked hook that left the owner session with setsid()', async () => {
    const root = tempDir('omc-darwin-fenced-hook-');
    const instanceId = 'darwin-fenced-hook';
    const { pid, startedAt } = await startOwner(true);
    const hook = await spawnNodeCandidate(root, markedEnv(instanceId));
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({
      status: 'ours-running', pids: [hook.pid], leaderAlive: false,
    });
    expect(isServiceOwnerGroupConfirmedStopped(pid, startedAt, startedAt, [root], instanceId)).toBe(false);
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 10_000, [root], instanceId))
      .resolves.toBe('terminated');
    await vi.waitFor(() => expect(isAlive(hook.pid!)).toBe(false), { timeout: 5_000 });
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
  });

  /** Starts a marked process with a terminal of its own. The process that holds the terminal has no marker. */
  async function spawnInTerminal(cwd: string, env: NodeJS.ProcessEnv, program = process.execPath, code = READY_SLEEP): Promise<number> {
    const script = [
      'import json, os, pty, sys',
      'pid, fd = pty.fork()',
      'if pid == 0: os.execve(sys.argv[1], [sys.argv[1], "-e", sys.argv[2]], json.loads(sys.argv[3]))',
      'os.read(fd, 1)',
      'print(pid, flush=True)',
      'while True: os.read(fd, 100)',
    ].join('\n');
    const holder = track(spawn('python3', ['-c', script, program, code, JSON.stringify(env)], {
      cwd, env: unmarkedEnv(), detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    }));
    const pid = Number(String((await once(holder.stdout!, 'data'))[0]).trim());
    expect(pid).toBeGreaterThan(1);
    return pid;
  }

  it.each([
    ['reports unknown for a marked Git hook', { GIT_PREFIX: '' }, 'unknown', 'unknown'],
    ['does not hold cleanup on a marked process that Git did not start', {}, 'stopped', 'already-dead'],
  ] as const)('%s with a terminal of its own, and does not kill it', async (_name, env, status, result) => {
    const root = tempDir('omc-darwin-fenced-terminal-');
    const instanceId = 'darwin-fenced-terminal';
    const { pid, startedAt } = await startOwner(true);
    const inherited = markedEnv(instanceId);
    delete inherited.GIT_PREFIX;
    const hook = await spawnInTerminal(root, { ...inherited, ...env });
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status });
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId)).resolves.toBe(result);
    expect(isAlive(hook)).toBe(true);
  });

  /** Starts a process that holds a terminal of its own, as an orphan or as a child of this process. Its environment is hidden. */
  async function spawnHiddenInTerminal(cwd: string, orphan: boolean): Promise<{ pid: number; parent: number }> {
    const script = [
      'import fcntl, os, sys, termios, time',
      'if sys.argv[1] == "orphan" and os.fork() > 0: os._exit(0)',
      'if os.getpid() != os.getsid(0): os.setsid()',
      'leader, terminal = os.openpty()',
      'fcntl.ioctl(terminal, termios.TIOCSCTTY, 0)',
      'time.sleep(0.3)',
      'print(os.getpid(), os.getppid(), flush=True)',
      'time.sleep(60)',
    ].join('\n');
    const child = track(spawn('python3', ['-c', script, orphan ? 'orphan' : 'child'], {
      cwd, env: unmarkedEnv(), detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    }));
    const [pid, parent] = String((await once(child.stdout!, 'data'))[0]).trim().split(' ').map(Number) as [number, number];
    native.hiddenEnvironments.add(pid);
    return { pid, parent };
  }

  it.each([
    ['reports unknown for a hidden process with a terminal that lost its parent', true, 'unknown', 'unknown'],
    ['does not hold cleanup on a hidden process in a terminal that a user opened', false, 'stopped', 'already-dead'],
  ] as const)('%s, inside the team paths', async (_name, orphan, status, result) => {
    const root = tempDir('omc-darwin-hidden-terminal-');
    const instanceId = 'darwin-hidden-terminal';
    const { pid, startedAt } = await startOwner(true);
    const hidden = await spawnHiddenInTerminal(root, orphan);
    try {
      // On Linux a subreaper, such as the user manager of systemd, can take the orphan instead of PID 1.
      if (orphan && hidden.parent !== 1 && !native.isMac) return;
      expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status });
      await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId)).resolves.toBe(result);
      expect(isAlive(hidden.pid)).toBe(true);
    } finally {
      if (isAlive(hidden.pid)) process.kill(hidden.pid, 'SIGKILL');
    }
  });

  /** Starts what a tmux server with one pane looks like: a process without a terminal and a child that has one. */
  async function spawnTerminalServer(cwd: string, env: NodeJS.ProcessEnv, clearPane: boolean): Promise<{ server: number; pane: number }> {
    const pane = [
      'import fcntl, os, termios, time',
      'leader, terminal = os.openpty()',
      'fcntl.ioctl(terminal, termios.TIOCSCTTY, 0)',
      'print(os.getpid(), flush=True)',
      'time.sleep(60)',
    ].join('\n');
    const script = [
      "const { spawn } = require('node:child_process');",
      `const env = ${clearPane} ? { PATH: process.env.PATH } : process.env;`,
      `spawn('python3', ['-c', ${JSON.stringify(pane)}], { env, detached: true, stdio: ['ignore', 'inherit', 'ignore'] });`,
      'setTimeout(() => {}, 60_000);',
    ].join('\n');
    const child = track(spawn(process.execPath, ['-e', script], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }));
    return { server: child.pid!, pane: Number(String((await once(child.stdout!, 'data'))[0]).trim()) };
  }

  it.each([
    ['skips the tmux server of the owner', false, false, false, 'stopped', 'already-dead'],
    ['skips the tmux server of the owner and ends the hook beside it', false, false, true, 'ours-running', 'terminated'],
    ['waits for the tmux server of a hook whose pane cleared its environment', true, true, false, 'unknown', 'unknown'],
  ] as const)('%s, in a team path', async (_name, fromHook, clearPane, beside, status, result) => {
    const root = tempDir('omc-darwin-terminal-server-');
    const instanceId = 'darwin-terminal-server';
    const { pid, startedAt } = await startOwner(true);
    const env = markedEnv(instanceId);
    delete env.GIT_PREFIX;
    const { server, pane } = await spawnTerminalServer(root, fromHook ? { ...env, GIT_PREFIX: '' } : env, clearPane);
    try {
      const hook = beside ? await spawnReady(process.execPath, ['-e', READY_SLEEP], root, { ...env, GIT_PREFIX: '' }) : undefined;
      expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId).status).toBe(status);
      await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 5_000, [root], instanceId)).resolves.toBe(result);
      if (hook) await vi.waitFor(() => expect(isAlive(hook.pid!)).toBe(false), { timeout: 5_000 });
      expect([isAlive(server), isAlive(pane)]).toEqual([true, true]);
    } finally {
      if (isAlive(pane)) process.kill(pane, 'SIGKILL');
    }
  });

  it.each([
    ['gpg-agent', true, 'stopped', 'already-dead'],
    ['ssh-agent', true, 'stopped', 'already-dead'],
    ['watchman', true, 'stopped', 'already-dead'],
    ['git-credential-cache--daemon', true, 'stopped', 'already-dead'],
    ['ssh: /tmp/a b/socket [mux]', true, 'stopped', 'already-dead'],
    ['ssh: /tmp/a b/socket', true, 'unknown', 'unknown'],
    ['helper', true, 'unknown', 'unknown'],
    ['helper', false, 'stopped', 'already-dead'],
    ['post-checkout', true, 'ours-running', 'terminated'],
  ] as const)('judges a marked %s outside the team paths as on Linux, with GIT_PREFIX: %s', async (program, fromGit, status, result) => {
    const root = tempDir('omc-darwin-agent-team-');
    const outside = tempDir('omc-darwin-agent-outside-');
    const instanceId = `darwin-agent-${program}`;
    const { pid, startedAt } = await startOwner(true);
    const env = markedEnv(instanceId);
    delete env.GIT_PREFIX;
    // A shared SSH connection is called `ssh` and then changes its title.
    const isTitle = program.startsWith('ssh: ');
    const file = join(outside, isTitle ? 'ssh' : program);
    symlinkSync(process.execPath, file);
    const other = await spawnReady(file, ['-e', isTitle ? `process.title = ${JSON.stringify(program)}; ${READY_SLEEP}` : READY_SLEEP], outside, fromGit ? { ...env, GIT_PREFIX: '' } : env);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId).status).toBe(status);
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 10_000, [root], instanceId)).resolves.toBe(result);
    if (result === 'terminated') await vi.waitFor(() => expect(isAlive(other.pid!)).toBe(false), { timeout: 5_000 });
    else expect(isAlive(other.pid!)).toBe(true);
  });

  it.each(['gpg-agent', 'git-credential-cache--daemon'])('does not block on or end a marked %s that Git started in a team path', async (program) => {
    const root = tempDir('omc-darwin-team-agent-');
    const instanceId = `darwin-team-agent-${program}`;
    const { pid, startedAt } = await startOwner(true);
    const file = join(root, program);
    symlinkSync(process.execPath, file);
    const agent = await spawnReady(file, ['-e', READY_SLEEP], root, { ...markedEnv(instanceId), GIT_PREFIX: '' });
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId)).resolves.toBe('already-dead');
    expect(isAlive(agent.pid!)).toBe(true);
  });

  const parentOf = (pid: number): number => Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());

  it.each([
    ['cleared GIT_PREFIX', 'delete env.GIT_PREFIX;', []],
    ['kept GIT_PREFIX', '', []],
    ['cleared its environment', 'for (const name of Object.keys(env)) delete env[name];', []],
    ['hides its environment', '', ['helper']],
    ['hides its environment like Git', '', ['helper', 'git']],
    ['became a process of another user', '', ['helper', 'user']],
    ['became a process of another user, while Git hides its environment', '', ['helper', 'git', 'user']],
  ] as const)('does not end Git while a helper that it waits for left the team paths and %s', async (_name, change, hides) => {
    const root = tempDir('omc-darwin-git-helper-team-');
    const outside = tempDir('omc-darwin-git-helper-outside-');
    const instanceId = 'darwin-git-helper';
    const git = join(outside, 'git');
    symlinkSync(process.execPath, git);
    const keepAlive = 'setInterval(() => {}, 1000);';
    const helper = `console.log(process.pid); ${keepAlive}`;
    const runGit = `const env = { ...process.env, GIT_PREFIX: '' }; ${change}
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { env, cwd: ${JSON.stringify(outside)}, detached: true, stdio: ['ignore', 'inherit', 'ignore'] }); ${keepAlive}`;
    const runOwner = `require('node:child_process').spawn(${JSON.stringify(git)}, ['-e', ${JSON.stringify(runGit)}], { cwd: ${JSON.stringify(root)}, stdio: ['ignore', 'inherit', 'ignore'] }); ${keepAlive}`;
    const env = markedEnv(instanceId);
    delete env.GIT_PREFIX;
    owner = spawn(process.execPath, ['-e', runOwner], { cwd: outside, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    hookPid = Number(String((await once(owner.stdout!, 'data'))[0]).trim());
    const pid = owner.pid!;
    for (const name of hides) {
      if (name === 'user') native.otherUsers.add(hookPid);
      else native.hiddenEnvironments.add(name === 'helper' ? hookPid : parentOf(hookPid));
    }
    asDarwin();
    const startedAt = strictProcessStartIdentityForPlatform(pid, 'darwin')!;

    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_500, [root], instanceId)).resolves.toBe('unknown');
    expect([isAlive(pid), isAlive(hookPid)]).toEqual([true, true]);

    process.kill(hookPid, 'SIGKILL');
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 10_000, [root], instanceId)).resolves.toBe('terminated');
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
  });

  it.each([
    ['an agent below the Git of the owner', 'gpg-agent', true, false, false],
    ['a helper below the Git of a user that hides its environment outside the team paths', 'helper', false, true, false],
    ['an editor below the Git of a user in a terminal, which hides its environment in a team path', 'editor', false, true, true],
    ['a helper below the Git of a user in a team path', 'helper', false, false, true],
  ] as const)('does not hold cleanup on %s', async (_name, program, marked, hidden, inTeam) => {
    const root = tempDir('omc-darwin-user-git-team-');
    const outside = tempDir('omc-darwin-user-git-outside-');
    const instanceId = 'darwin-user-git';
    const { pid, startedAt } = await startOwner(true);
    const git = join(outside, 'git');
    symlinkSync(process.execPath, git);
    symlinkSync(process.execPath, join(outside, program));
    const env = unmarkedEnv();
    delete env.GIT_PREFIX;
    // Only the child prints, so Git and the child both run once it is ready.
    const runGit = `require('node:child_process').spawn(${JSON.stringify(join(outside, program))}, ['-e', ${JSON.stringify(READY_SLEEP)}], {
      cwd: ${JSON.stringify(outside)}, env: ${JSON.stringify(env)}, stdio: ['ignore', 'inherit', 'ignore'] }); setInterval(() => {}, 1000);`;
    const cwd = inTeam ? root : outside;
    const gitPid = program === 'editor'
      ? await spawnInTerminal(cwd, env, git, runGit)
      : (await spawnReady(git, ['-e', runGit], cwd, marked ? { ...env, ...markedEnv(instanceId) } : env)).pid!;
    if (hidden) native.hiddenEnvironments.add(gitPid);
    const child = Number(execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).split('\n')
      .map((line) => line.trim().split(/\s+/)).find(([, parent]) => Number(parent) === gitPid)![0]);
    try {
      // The marked Git itself is a helper of the owner outside the team paths that Git did not start.
      expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
      await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId)).resolves.toBe('already-dead');
      expect([isAlive(gitPid), isAlive(child)]).toEqual([true, true]);
    } finally {
      if (isAlive(child)) process.kill(child, 'SIGKILL');
    }
  });

  it('ends a marked hook after another process got the PID of the owner, and leaves that process alone', async () => {
    const root = tempDir('omc-darwin-reused-pid-');
    const instanceId = 'darwin-reused-pid';
    const { startedAt } = await startOwner(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const other = await spawnNodeCandidate(root, markedEnv(instanceId));
    expect(inspectServiceOwnerGroup(other.pid!, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
    // With the PID of the owner in this process, the other one is a hook that still runs.
    expect(inspectServiceOwnerGroup(process.pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'ours-running', pids: [other.pid], leaderAlive: false });
    const hook = await spawnNodeCandidate(root, markedEnv(instanceId));
    expect(inspectServiceOwnerGroup(other.pid!, startedAt, startedAt, [root], instanceId)).toEqual({
      status: 'ours-running', pids: [hook.pid], leaderAlive: false,
    });
    await expect(terminateServiceOwnerProcessGroup(other.pid!, startedAt, startedAt, 10_000, [root], instanceId)).resolves.toBe('terminated');
    await vi.waitFor(() => expect(isAlive(hook.pid!)).toBe(false), { timeout: 5_000 });
    expect(isAlive(other.pid!)).toBe(true);
  });

  it.each([
    ['waits for a helper of a hook', 'helper', true, 'unknown', 'unknown'],
    ['waits for a helper of a hook outside the team paths', 'helper', false, 'unknown', 'unknown'],
    ['does not wait for an agent that a hook started', 'gpg-agent', true, 'stopped', 'already-dead'],
  ])('%s that got the PID of the owner and has its own session, and never ends it', async (_name, program, inTeam, status, result) => {
    const root = tempDir('omc-darwin-session-reuse-');
    const outside = tempDir('omc-darwin-session-reuse-outside-');
    const instanceId = 'darwin-session-reuse';
    const { startedAt } = await startOwner(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const file = join(root, program);
    symlinkSync(process.execPath, file);
    const helper = await spawnReady(file, ['-e', READY_SLEEP], inTeam ? root : outside, { ...markedEnv(instanceId), GIT_PREFIX: '' });
    expect(inspectServiceOwnerGroup(helper.pid!, startedAt, startedAt, [root], instanceId)).toEqual({ status });
    await expect(terminateServiceOwnerProcessGroup(helper.pid!, startedAt, startedAt, 1_000, [root], instanceId)).resolves.toBe(result);
    expect(isAlive(helper.pid!)).toBe(true);
  });

  it('ends a running owner that was itself started by a Git hook', async () => {
    const root = tempDir('omc-darwin-owner-in-hook-');
    const instanceId = 'darwin-owner-in-hook';
    const started = await spawnNodeCandidate(root, { ...markedEnv(instanceId), GIT_PREFIX: '' });
    asDarwin();
    const startedAt = strictProcessStartIdentityForPlatform(started.pid!, 'darwin')!;
    await expect(terminateServiceOwnerProcessGroup(started.pid!, startedAt, startedAt, 5_000, [root], instanceId)).resolves.toBe('terminated');
    await vi.waitFor(() => expect(isAlive(started.pid!)).toBe(false), { timeout: 5_000 });
  });

  it.each([
    ['waits for a hook that runs the shutdown itself, and never ends it', 'shutdown'],
    ['finds and ends a hook whose child got the PID of the owner, and that child', 'reuse'],
  ])('%s', async (_name, kind) => {
    const root = tempDir('omc-darwin-hook-child-');
    const instanceId = 'darwin-hook-child';
    const { pid, startedAt } = await startOwner(true);
    const hook = track(spawn(process.execPath, ['-e', `
      console.log(require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid);
      setInterval(() => {}, 1000);
    `], { cwd: root, env: { ...markedEnv(instanceId), GIT_PREFIX: '' }, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }));
    const child = Number(String((await once(hook.stdout!, 'data'))[0]).trim());
    const own = Object.getOwnPropertyDescriptor(process, 'pid')!;
    try {
      if (kind === 'shutdown') {
        Object.defineProperty(process, 'pid', { ...own, value: child });
        expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'unknown' });
        await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId)).resolves.toBe('unknown');
        expect(isAlive(hook.pid!)).toBe(true);
      } else {
        expect(inspectServiceOwnerGroup(child, startedAt, startedAt, [root], instanceId)).toMatchObject({
          status: 'ours-running', pids: expect.arrayContaining([hook.pid]),
        });
        await expect(terminateServiceOwnerProcessGroup(child, startedAt, startedAt, 10_000, [root], instanceId)).resolves.toBe('terminated');
        await vi.waitFor(() => expect([isAlive(hook.pid!), isAlive(child)]).toEqual([false, false]), { timeout: 5_000 });
      }
    } finally {
      Object.defineProperty(process, 'pid', own);
      if (isAlive(child)) process.kill(child, 'SIGKILL');
    }
  });

  it('reports unknown and never kills a hidden-environment process inside the team paths', async () => {
    const root = tempDir('omc-darwin-fenced-hidden-');
    const instanceId = 'darwin-fenced-hidden';
    const { pid, startedAt } = await startOwner(true);
    const hidden = await spawnHiddenShellCandidate(root);
    expect(isAlive(hidden.pid!)).toBe(true);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'unknown' });
    expect(isServiceOwnerGroupConfirmedStopped(pid, startedAt, startedAt, [root], instanceId)).toBe(false);
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId))
      .resolves.toBe('unknown');
    expect(isAlive(hidden.pid!)).toBe(true);
  });

  it.each(['ssh: /tmp/a b/socket [mux]', 'gpg-agent'])('does not hold cleanup on `%s` with a hidden environment inside the team paths', async (program) => {
    const root = tempDir('omc-darwin-hidden-agent-');
    const instanceId = 'darwin-hidden-agent';
    const { pid, startedAt } = await startOwner(true);
    const isTitle = program.startsWith('ssh: ');
    const file = join(root, isTitle ? 'ssh' : program);
    symlinkSync(process.execPath, file);
    const agent = await spawnReady(file, ['-e', isTitle ? `process.title = ${JSON.stringify(program)}; ${READY_SLEEP}` : READY_SLEEP], root, unmarkedEnv());
    native.hiddenEnvironments.add(agent.pid!);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId))
      .resolves.toBe('already-dead');
    expect(isAlive(agent.pid!)).toBe(true);
  });

  it('reports unknown when the working directory of a hidden-environment process cannot be read', async () => {
    const root = tempDir('omc-darwin-fenced-hidden-cwd-');
    const instanceId = 'darwin-fenced-hidden-cwd';
    const { pid, startedAt } = await startOwner(true);
    const hidden = await spawnHiddenShellCandidate(root);
    native.unreadableCwds.add(hidden.pid!);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'unknown' });
    expect(isAlive(hidden.pid!)).toBe(true);
  });

  it('does not hold cleanup on a readable environment without the marker', async () => {
    const root = tempDir('omc-darwin-fenced-unmarked-');
    const instanceId = 'darwin-fenced-unmarked';
    const { pid, startedAt } = await startOwner(true);
    const other = await spawnNodeCandidate(root, unmarkedEnv());
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId))
      .resolves.toBe('already-dead');
    expect(isAlive(other.pid!)).toBe(true);
  });

  it('does not hold cleanup on a hidden environment outside the team paths', async () => {
    const root = tempDir('omc-darwin-fenced-team-');
    const outside = tempDir('omc-darwin-fenced-outside-');
    const instanceId = 'darwin-fenced-outside';
    const { pid, startedAt } = await startOwner(true);
    const hidden = await spawnHiddenShellCandidate(outside);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId))
      .resolves.toBe('already-dead');
    expect(isAlive(hidden.pid!)).toBe(true);
  });

  it('does not hold cleanup on a marked process that started before the owner', async () => {
    const root = tempDir('omc-darwin-fenced-older-');
    const instanceId = 'darwin-fenced-older';
    const older = await spawnNodeCandidate(root, markedEnv(instanceId));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { pid, startedAt } = await startOwner(true);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'stopped' });
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId))
      .resolves.toBe('already-dead');
    expect(isAlive(older.pid!)).toBe(true);
  });

  it('cannot tell without the environment and working-directory calls of the native addon', async () => {
    const root = tempDir('omc-darwin-fenced-old-addon-');
    const instanceId = 'darwin-fenced-old-addon';
    const { pid, startedAt } = await startOwner(true);
    const hook = await spawnNodeCandidate(root, markedEnv(instanceId));
    native.hasEnvironment = false;
    native.hasCwd = false;
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt, [root], instanceId)).toEqual({ status: 'unknown' });
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 1_000, [root], instanceId))
      .resolves.toBe('unknown');
    expect(isAlive(hook.pid!)).toBe(true);
  });
});
