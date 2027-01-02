// The record of the hooks that an unfinished shutdown knew, which the next shutdown reads in another process.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inspectServiceOwnerGroup, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { unfinishedHooksOf } from '../runtime-owner-unfinished-hooks.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxProcStat } from '../scale-up-descendants.js';
import { canonicalTeamStatePath, TeamPaths } from '../state-paths.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { endOwnerOfGroupLeaver } from './helpers/group-leaver.js';

const INSTANCE_ID = 'unfinished-hooks-instance';
const DEAD_OWNER_PID = 2_147_483_647;

describe.skipIf(process.platform !== 'linux')('the record of the hooks of an unfinished shutdown', () => {
  let root: string;
  let hook: ChildProcess;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-unfinished-hooks-')));
    // No scan knows it: it has no marker and works outside the team.
    // It starts a child in a session of its own once a file asks for one.
    hook = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(join(root, 'start'))})) return;
        clearInterval(timer);
        const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(join(root, 'child.pid'))}, String(child.pid));
        setInterval(() => {}, 1000);
      }, 1);
    `], { cwd: tmpdir(), env: {}, detached: true, stdio: 'ignore' });
    unfinishedHooksOf(DEAD_OWNER_PID, currentProcessStartIdentity()!, [root], INSTANCE_ID).add([{
      pid: hook.pid!, session: hook.pid!, startTicks: readLinuxProcStat(hook.pid!)!.startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true,
    }]);
  });

  afterEach(() => {
    hook.kill('SIGKILL');
    rmSync(folder(), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const folder = (): string => dirname(canonicalTeamStatePath(root, TeamPaths.unfinishedHooks('any')));
  const recordFile = (): string => join(folder(), readdirSync(folder())[0]!);
  const inspect = (instance = INSTANCE_ID): string => (
    inspectServiceOwnerGroup(DEAD_OWNER_PID, currentProcessStartIdentity()!, currentStrictProcessStartIdentity()!, [root], instance).status
  );
  const terminate = (): Promise<string> => (
    terminateServiceOwnerProcessGroup(DEAD_OWNER_PID, currentProcessStartIdentity()!, currentStrictProcessStartIdentity()!, 10_000, [root], INSTANCE_ID)
  );
  const isRunning = (): boolean => /^[^ZX]$/.test(readLinuxProcStat(hook.pid!)?.state ?? 'X');

  it('keeps cleanup waiting for a hook in it, and is gone once a shutdown has ended that hook', async () => {
    expect(inspect()).toBe('ours-running');
    expect(inspect('another-instance')).toBe('stopped');
    await expect(terminate()).resolves.toBe('terminated');
    expect(isRunning()).toBe(false);
    expect(readdirSync(folder())).toEqual([]);
    expect(inspect()).toBe('stopped');
  }, 20_000);

  it('ends no process in the session of an ended process that can have had the PID of the hook after it', async () => {
    const leader = spawn(process.execPath, ['-e', `
      console.log(require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid);
      setInterval(() => {}, 1000);
    `], { cwd: tmpdir(), env: {}, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const child = Number(String((await once(leader.stdout!, 'data'))[0]).trim());
    try {
      const record = unfinishedHooksOf(DEAD_OWNER_PID, currentProcessStartIdentity()!, [root], INSTANCE_ID);
      const [member] = record.read().values();
      record.remove([member!]);
      record.add([{ ...member!, pid: leader.pid!, session: leader.pid!, startTicks: readLinuxProcStat(leader.pid!)!.startTicks - 1 }]);
      // While it runs, its start time shows that it is not the hook.
      expect(inspect()).toBe('stopped');
      leader.kill('SIGKILL');
      await expect.poll(() => readLinuxProcStat(leader.pid!)).toBeNull();
      expect(inspect()).toBe('unknown');
      await expect(terminate()).resolves.toBe('unknown');
      expect(readLinuxProcStat(child)?.state).toMatch(/^[^ZXTt]$/);
      process.kill(child, 'SIGKILL');
      await expect.poll(inspect).toBe('stopped');
    } finally {
      leader.kill('SIGKILL');
      try {
        process.kill(child, 'SIGKILL');
      } catch {
        // It has ended.
      }
    }
  }, 20_000);

  it('leaves no child that the hook starts right before it is ended', async () => {
    const childFile = join(root, 'child.pid');
    const kill = process.kill.bind(process);
    const spied = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === hook.pid && signal === 'SIGKILL') {
        writeFileSync(join(root, 'start'), '');
        const until = Date.now() + 1_500;
        while (!existsSync(childFile) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      return kill(pid, signal);
    });
    try {
      await expect(terminate()).resolves.toBe('terminated');
    } finally {
      spied.mockRestore();
    }
    expect(isRunning()).toBe(false);
    const child = existsSync(childFile) ? Number(readFileSync(childFile, 'utf8')) : undefined;
    const isLeft = child !== undefined && /^[^ZX]$/.test(readLinuxProcStat(child)?.state ?? 'X');
    if (isLeft) process.kill(child!, 'SIGKILL');
    expect(isLeft).toBe(false);
  }, 20_000);

  it('leaves no child that a hook starts when it sees the owner end', async () => {
    const childFile = join(root, 'late.pid');
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: tmpdir(), detached: true, stdio: 'ignore' });
    // With this hook gone, nothing shows whose its child is.
    const watcher = spawn(process.execPath, ['-e', `
      const ended = () => { try { return /^[ZX]/.test(require('node:fs').readFileSync('/proc/${owner.pid}/stat', 'utf8').split(') ')[1]); } catch { return true; } };
      const timer = setInterval(() => {
        if (!ended()) return;
        clearInterval(timer);
        const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
        require('node:fs').writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
        process.exit();
      }, 1);
    `], { cwd: tmpdir(), env: {}, detached: true, stdio: 'ignore' });
    const stateOf = (pid: number): string => readLinuxProcStat(pid)?.state ?? 'X';
    const identity = [currentProcessStartIdentity(owner.pid)!, currentStrictProcessStartIdentity(owner.pid)!] as const;
    unfinishedHooksOf(owner.pid!, identity[0], [root], INSTANCE_ID).add([{
      pid: watcher.pid!, session: watcher.pid!, startTicks: readLinuxProcStat(watcher.pid!)!.startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true,
    }]);
    // Once it runs its script it has timers, and sleeps between them.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const kill = process.kill.bind(process);
    const spied = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      const sent = kill(pid, signal);
      if (pid === -owner.pid! && signal === 'SIGKILL') {
        // Time for a hook that runs to react before the next scan.
        const until = Date.now() + 1_500;
        while (!(existsSync(childFile) && /^[ZX]/.test(stateOf(watcher.pid!))) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      return sent;
    });
    let child: number | undefined;
    try {
      await expect(terminateServiceOwnerProcessGroup(owner.pid!, ...identity, 10_000, [root], INSTANCE_ID)).resolves.toBe('terminated');
    } finally {
      spied.mockRestore();
      if (existsSync(childFile)) child = Number(readFileSync(childFile, 'utf8'));
      const isLeft = child !== undefined && /^[^ZX]$/.test(stateOf(child));
      for (const pid of [owner.pid!, watcher.pid!, ...(isLeft ? [child!] : [])]) if (/^[^ZX]$/.test(stateOf(pid))) kill(pid, 'SIGKILL');
      expect(isLeft).toBe(false);
    }
    expect(child).toBeUndefined();
  }, 20_000);

  it.each([[[] as string[], undefined], [['root'], INSTANCE_ID]])('leaves no child of a hook that only left the group of the owner, with team paths %j', async (paths, instance) => {
    await expect(endOwnerOfGroupLeaver((owner) => terminateServiceOwnerProcessGroup(
      owner, currentProcessStartIdentity(owner)!, currentStrictProcessStartIdentity(owner)!, 10_000, paths.map(() => root), instance,
    ))).resolves.toEqual({ status: 'terminated', isLeft: false });
  }, 20_000);

  it('lets a hook go on that it stopped and could not end', async () => {
    const kill = process.kill.bind(process);
    const signals: unknown[] = [];
    const spied = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === hook.pid) signals.push(signal);
      if (signal === 'SIGKILL') throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    try {
      await expect(terminate()).resolves.toBe('unknown');
    } finally {
      spied.mockRestore();
    }
    expect(signals).toEqual(['SIGSTOP', 'SIGKILL', 'SIGCONT']);
    await expect.poll(() => readLinuxProcStat(hook.pid!)?.state).toMatch(/^[RSD]$/);
    expect(inspect()).toBe('ours-running');
  }, 20_000);

  it('says nothing after a reboot, when its start ticks can be those of another process', async () => {
    const record = JSON.parse(readFileSync(recordFile(), 'utf8')) as object;
    writeFileSync(recordFile(), JSON.stringify({ ...record, boot: 'an-earlier-boot' }));
    expect(inspect()).toBe('stopped');
    await expect(terminate()).resolves.toBe('already-dead');
    expect(isRunning()).toBe(true);
  }, 20_000);

  it.each([
    ['is cut off', '{"hooks": ['],
    ['has no list', '{"boot": "x"}'],
    ['has a hook without a start time', '{"hooks": [{"pid": 4242, "session": 4242, "hookMarker": "a=b"}]}'],
    ['names a process group', '{"hooks": [{"pid": -4242, "session": 4242, "startTicks": 1, "hookMarker": "a=b"}]}'],
  ])('keeps cleanup waiting if it %s, without ending anything', async (_name, content) => {
    writeFileSync(recordFile(), content);
    expect(inspect()).toBe('unknown');
    await expect(terminate()).resolves.toBe('unknown');
    expect(isRunning()).toBe(true);
  }, 20_000);
});
