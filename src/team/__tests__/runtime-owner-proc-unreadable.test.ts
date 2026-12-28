import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ path: '', code: 'EACCES' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realReadFileSync = actual.readFileSync;
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      if (fault.path && String(args[0]) === fault.path) {
        throw Object.assign(new Error(`${fault.code}: simulated /proc read failure`), { code: fault.code });
      }
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
  };
});

import { inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped } from '../runtime-owner-process-tree.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const startedPids: number[] = [];

afterEach(() => {
  fault.path = '';
  fault.code = 'EACCES';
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

async function spawnDeadLeaderWithLiveChild(): Promise<{
  leaderPid: number;
  childPid: number;
  leaderStart: string;
  leaderStrict: string;
}> {
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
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
});
