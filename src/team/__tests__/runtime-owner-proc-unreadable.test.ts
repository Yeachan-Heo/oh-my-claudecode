import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  path: '', code: 'EACCES', procStatPath: '', procStatContent: '', procEntries: null as string[] | null,
  extraPath: '', extraCode: '', extraContent: '', exitsPerScan: 0, hiddenPid: 0, failingLists: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realReadFileSync = actual.readFileSync;
  const realReaddirSync = actual.readdirSync;
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof realReaddirSync>) => {
      if (fault.failingLists > 0 && String(args[0]) === '/proc') {
        fault.failingLists -= 1;
        throw Object.assign(new Error('EIO: simulated /proc list failure'), { code: 'EIO' });
      }
      if (fault.procEntries && String(args[0]) === '/proc') {
        // One stale list; the next read is the real one.
        const stale = fault.procEntries;
        fault.procEntries = null;
        return stale;
      }
      if (fault.exitsPerScan > 0 && String(args[0]) === '/proc') {
        fault.exitsPerScan -= 1;
        // This PID is absent from /proc, so the scan sees a process that exited after it was listed.
        return [...(realReaddirSync(...args) as unknown as string[]).filter(entry => entry !== String(fault.hiddenPid)), '2147483646'];
      }
      return realReaddirSync(...args);
    }) as typeof realReaddirSync,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      if (fault.extraPath && String(args[0]) === fault.extraPath) {
        if (fault.extraContent) return fault.extraContent;
        if (fault.extraCode) {
          throw Object.assign(new Error(`${fault.extraCode}: simulated /proc read failure`), { code: fault.extraCode });
        }
      }
      if (fault.procStatPath && String(args[0]) === fault.procStatPath) {
        const content = fault.procStatContent;
        fault.procStatPath = '';
        return content;
      }
      if (fault.path && String(args[0]) === fault.path) {
        throw Object.assign(new Error(`${fault.code}: simulated /proc read failure`), { code: fault.code });
      }
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
  };
});

import { inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxProcStat } from '../scale-up-descendants.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { startOwnerWithMovingHook } from './helpers/moving-hook.js';

const startedPids: number[] = [];

afterEach(() => {
  fault.path = '';
  fault.code = 'EACCES';
  fault.procStatPath = '';
  fault.procStatContent = '';
  fault.procEntries = null;
  fault.extraPath = '';
  fault.extraCode = '';
  fault.extraContent = '';
  fault.exitsPerScan = 0;
  fault.hiddenPid = 0;
  fault.failingLists = 0;
  for (const pid of startedPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // best-effort cleanup for a process this test started
    }
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

interface LeaderChildFixture {
  leader: ChildProcess;
  leaderPid: number;
  childPid: number;
  leaderStart: string;
  leaderStrict: string;
}

async function spawnLeaderWithLiveChild(
  childScript = "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
): Promise<LeaderChildFixture> {
  const script = `
    const { spawn } = require('node:child_process');
    ${childScript}
    process.stdout.write(String(child.pid) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const leader: ChildProcess = spawn(process.execPath, ['-e', script], {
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
  const leaderStart = currentProcessStartIdentity(leaderPid);
  const leaderStrict = currentStrictProcessStartIdentity(leaderPid);
  if (!leaderStart || !leaderStrict) throw new Error('fixture process identity unavailable');
  return { leader, leaderPid, childPid, leaderStart, leaderStrict };
}

async function killAndReapLeader(leader: ChildProcess, leaderPid: number): Promise<void> {
  const exit = new Promise<void>(resolve => leader.once('exit', () => resolve()));
  process.kill(leaderPid, 'SIGKILL');
  await exit;
  await waitFor(() => {
    try {
      process.kill(leaderPid, 0);
      return false;
    } catch {
      return true;
    }
  });
}

async function spawnDeadLeaderWithLiveChild(): Promise<{
  leaderPid: number;
  childPid: number;
  leaderStart: string;
  leaderStrict: string;
}> {
  const fixture = await spawnLeaderWithLiveChild();
  await killAndReapLeader(fixture.leader, fixture.leaderPid);
  const { leaderPid, childPid, leaderStart, leaderStrict } = fixture;
  return { leaderPid, childPid, leaderStart, leaderStrict };
}

async function spawnDeadLeaderWithLiveSessionChild(): Promise<{
  leaderPid: number;
  childPid: number;
  leaderStart: string;
  leaderStrict: string;
}> {
  const childScript = "const child = spawn('python3', ['-c', 'import os, time; os.setpgid(0, 0); time.sleep(60)'], { stdio: 'ignore' });";
  const fixture = await spawnLeaderWithLiveChild(childScript);
  await waitFor(() => {
    try {
      const stat = readLinuxProcStat(fixture.childPid);
      return stat?.pgid === fixture.childPid && stat.session === fixture.leaderPid;
    } catch {
      return false;
    }
  });
  await killAndReapLeader(fixture.leader, fixture.leaderPid);
  const { leaderPid, childPid, leaderStart, leaderStrict } = fixture;
  return { leaderPid, childPid, leaderStart, leaderStrict };
}

describe('service owner group inspection tolerates unreadable /proc entries', () => {
  it.skipIf(process.platform !== 'linux')(
    'keeps an empty group confirmed stopped when one unrelated /proc entry is unreadable',
    () => {
      const start = currentProcessStartIdentity();
      if (!start) throw new Error('fixture process identity unavailable');
      fault.path = '/proc/1/stat';
      expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, start)).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'keeps an empty group confirmed stopped when one unrelated /proc entry fails with EIO',
    () => {
      const start = currentProcessStartIdentity();
      if (!start) throw new Error('fixture process identity unavailable');
      fault.path = '/proc/1/stat';
      fault.code = 'EIO';
      expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, start)).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'returns unknown and refuses cleanup when a surviving group member stat fails with EIO',
    async () => {
      const { leaderPid, childPid, leaderStart, leaderStrict } = await spawnDeadLeaderWithLiveChild();
      fault.path = `/proc/${childPid}/stat`;
      fault.code = 'EIO';
      expect(inspectServiceOwnerGroup(leaderPid, leaderStart, leaderStrict)).toEqual({ status: 'unknown' });
      expect(isServiceOwnerGroupConfirmedStopped(leaderPid, leaderStart, leaderStrict)).toBe(false);
      expect(() => process.kill(childPid, 0)).not.toThrow();
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'keeps a live session child unreadable with EIO inconclusive when the original group is empty',
    async () => {
      const { leaderPid, childPid, leaderStart, leaderStrict } = await spawnDeadLeaderWithLiveSessionChild();
      fault.path = `/proc/${childPid}/stat`;
      fault.code = 'EIO';
      expect(inspectServiceOwnerGroup(leaderPid, leaderStart, leaderStrict)).toEqual({ status: 'unknown' });
      expect(isServiceOwnerGroupConfirmedStopped(leaderPid, leaderStart, leaderStrict)).toBe(false);
      expect(() => process.kill(childPid, 0)).not.toThrow();
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'confirms an empty session after many scans that an unrelated exit interrupted',
    () => {
      const start = currentProcessStartIdentity();
      if (!start) throw new Error('fixture process identity unavailable');
      fault.exitsPerScan = 10;
      expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, start)).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'ends an owner whose parent reads its exit late while other processes end during every scan',
    async () => {
      // `exec sleep` never reads the exit of the owner. After it, init does.
      const parent = spawn('sh', ['-c', 'setsid sleep 60 & echo $!; exec sleep 2'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const pid = Number(await new Promise<string>((resolve) => parent.stdout!.once('data', (data) => resolve(String(data)))));
      startedPids.push(parent.pid!, pid);
      await waitFor(() => readLinuxProcStat(pid)?.session === pid);
      const identity = [pid, currentProcessStartIdentity(pid)!, currentStrictProcessStartIdentity(pid)!] as const;
      fault.exitsPerScan = Number.MAX_SAFE_INTEGER;
      await expect(terminateServiceOwnerProcessGroup(...identity, 10_000)).resolves.toBe('terminated');
      expect(readLinuxProcStat(pid)?.state ?? 'X').toMatch(/^[ZX]$/);
      expect(inspectServiceOwnerGroup(...identity)).toEqual({ status: 'stopped' });
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'finds a session member that each of the first scans missed behind an exit',
    async () => {
      const { leaderPid, childPid, leaderStart, leaderStrict } = await spawnDeadLeaderWithLiveSessionChild();
      fault.exitsPerScan = 20;
      fault.hiddenPid = childPid;
      expect(inspectServiceOwnerGroup(leaderPid, leaderStart, leaderStrict))
        .toEqual({ status: 'ours-running', pids: [childPid], leaderAlive: false });
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'uses the group probe for a foreign /proc entry whose stat and status cannot be read',
    () => {
      const start = currentProcessStartIdentity();
      if (!start) throw new Error('fixture process identity unavailable');
      fault.path = '/proc/1/stat';
      fault.code = 'EACCES';
      fault.extraPath = '/proc/1/status';
      fault.extraCode = 'EACCES';
      expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, start)).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'finds a live group member that the first /proc list left out when the listed PID has exited',
    async () => {
      const { leaderPid, childPid, leaderStart, leaderStrict } = await spawnDeadLeaderWithLiveChild();
      // The snapshot contains the dead leader but not the child it forked after that list was read.
      fault.procEntries = [String(leaderPid)];
      expect(inspectServiceOwnerGroup(leaderPid, leaderStart, leaderStrict)).toMatchObject({ status: 'ours-running', leaderAlive: false });
      expect(() => process.kill(childPid, 0)).not.toThrow();
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'scans the surviving group when the owner disappears between stat and identity probe',
    async () => {
      const { leader, leaderPid, childPid, leaderStart, leaderStrict } = await spawnLeaderWithLiveChild();
      const liveStat = readFileSync(`/proc/${leaderPid}/stat`, 'utf8');
      await killAndReapLeader(leader, leaderPid);
      // The first stat read still sees the owner; the identity probe that follows observes ESRCH.
      fault.procStatPath = `/proc/${leaderPid}/stat`;
      fault.procStatContent = liveStat;
      expect(inspectServiceOwnerGroup(leaderPid, leaderStart, leaderStrict)).toEqual({
        status: 'ours-running', pids: [childPid], leaderAlive: false,
      });
      expect(isServiceOwnerGroupConfirmedStopped(leaderPid, leaderStart, leaderStrict)).toBe(false);
      expect(() => process.kill(childPid, 0)).not.toThrow();
    },
    20_000,
  );
});

describe.runIf(process.platform === 'linux')('an owner with a hook while the list of processes cannot be read', () => {
  it.each([
    ['ends the hook too when the list can be read again', 1, 'terminated', []],
    ['ends nothing while the list stays unreadable', Infinity, 'unknown', ['owner', 'hook']],
  ])('%s', async (_name, failures, result, left) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-proc-list-')));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-proc-list-outside-')));
    try {
      const instance = 'proc-list-instance';
      const { owner, helperPid } = startOwnerWithMovingHook(root, outside, { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instance });
      startedPids.push(owner.pid!);
      await waitFor(() => helperPid() > 0);
      const hook = helperPid();
      startedPids.push(hook);
      const startedAt = currentProcessStartIdentity(owner.pid!)!;
      const strict = currentStrictProcessStartIdentity(owner.pid!)!;
      fault.failingLists = failures;
      await expect(terminateServiceOwnerProcessGroup(owner.pid!, startedAt, strict, failures === 1 ? 10_000 : 500, [root], instance)).resolves.toBe(result);
      fault.failingLists = 0;
      const isRunning = (pid: number): boolean => /^[^ZX]$/.test(readLinuxProcStat(pid)?.state ?? 'X');
      expect([['owner', owner.pid!] as const, ['hook', hook] as const].filter(([, pid]) => isRunning(pid)).map(([name]) => name)).toEqual(left);
    } finally {
      for (const pid of startedPids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // It has ended.
        }
      }
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  }, 30_000);
});
