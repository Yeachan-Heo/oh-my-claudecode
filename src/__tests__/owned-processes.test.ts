import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { once } from 'events';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { groupAlive, listOwned, processRegistryEnabled, registerOwned, unregisterOwned } from '../../scripts/lib/owned-processes.mjs';
import { dispatch } from '../../scripts/lib/council/runner.mjs';
// @ts-expect-error Local helper module is JavaScript, loaded directly by the tests.
import { processStartIdentity } from '../../scripts/lib/state-lock.mjs';

// This file runs on Windows too (test-windows in ci.yml): only the seat tests need a POSIX shell.
const children: ChildProcess[] = [];

// The PID namespace this process registers in, as scripts/lib/owned-processes.mjs reads it (null where there is none).
const CURRENT_NAMESPACE = process.platform === 'linux' ? readlinkSync('/proc/self/ns/pid') : null;

const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

// True when /proc shows the pid as a zombie (ended, not reaped).
function isZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return false;
  }
}

function sleeper(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.push(child);
  return child;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid as number;
}

describe('owned process registry', () => {
  let home: string;
  let previousHome: string | undefined;
  let previousUserHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousSwitch: string | undefined;

  const registryDir = () => join(home, 'state', 'processes');

  function writeRecord(record: Record<string, unknown>): string {
    mkdirSync(registryDir(), { recursive: true });
    const name = `${randomUUID()}.json`;
    writeFileSync(join(registryDir(), name), JSON.stringify({ version: 1, createdAt: new Date().toISOString(), group: false, kind: 'test', pidNamespace: CURRENT_NAMESPACE, ...record }));
    return name;
  }

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-owned-processes-')));
    previousHome = process.env.OMC_HOME;
    previousUserHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousSwitch = process.env.OMC_PROCESS_REGISTRY;
    process.env.OMC_HOME = home;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_PROCESS_REGISTRY = '1';
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    if (previousUserHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousUserHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousSwitch === undefined) delete process.env.OMC_PROCESS_REGISTRY;
    else process.env.OMC_PROCESS_REGISTRY = previousSwitch;
    rmSync(home, { recursive: true, force: true });
  });

  it('lists a real child as running, then no longer lists it once unregistered, and does not end it', () => {
    const child = sleeper();
    const pid = child.pid as number;
    const registration = registerOwned({ pid, kind: 'test', group: false });
    expect(registration).not.toBeNull();

    const entry = listOwned().processes.find((p: { pid: number }) => p.pid === pid);
    expect(entry).toMatchObject({ pid, parentPid: process.pid, kind: 'test', group: false, state: 'running' });

    unregisterOwned(registration);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toBeUndefined();
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });

  it('keeps only the record of its own registration when unregistering', () => {
    const first = registerOwned({ pid: (sleeper().pid as number), kind: 'test', group: false });
    const second = registerOwned({ pid: (sleeper().pid as number), kind: 'test', group: false });
    unregisterOwned(first);
    const left = listOwned().processes.map((p: { id: string }) => p.id);
    expect(left).toEqual([second?.id]);
  });

  it('marks a live process whose registering process is gone as orphan', async () => {
    const child = sleeper();
    const pid = child.pid as number;
    expect(processStartIdentity(pid)).toEqual(expect.any(String));
    const parentPid = await deadPid();
    writeRecord({ pid, processStart: processStartIdentity(pid), parentPid, parentStart: 'parent-start-of-a-dead-process' });

    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, parentPid, state: 'orphan' })]);
  });

  it.skipIf(process.platform === 'win32')('keeps the record of a group whose leader ended while a member lives on, as orphan', async () => {
    const leader = spawn(process.execPath, ['-e', "const { spawn } = require('child_process'); const member = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); member.unref(); console.log(member.pid);"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const pid = leader.pid as number;
    const registration = registerOwned({ pid, kind: 'test', group: true });
    let out = '';
    leader.stdout?.setEncoding('utf8');
    leader.stdout?.on('data', (chunk: string) => { out += chunk; });
    try {
      await once(leader, 'close');
      expect(Number(out.trim())).toBeGreaterThan(0);
      expect(registration).not.toBeNull();

      unregisterOwned(registration);
      expect(listOwned().processes).toEqual([expect.objectContaining({ pid, group: true, state: 'orphan' })]);
    } finally {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // The group has already ended.
      }
    }
  });

  // Same pattern as the zombie test in advisor-limit.test.mjs: the parent does not reap the leader, and the synchronous waits
  // below keep the event loop from collecting it, so it stays a zombie with its group id.
  it.skipIf(process.platform !== 'linux')('reads a group whose only member is a zombie as not alive', () => {
    const leader = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    children.push(leader);
    const pid = leader.pid as number;
    expect(groupAlive(pid)).toBe(true);

    leader.kill('SIGKILL');
    for (let tries = 100; !isZombie(pid) && tries > 0; tries -= 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    expect(isZombie(pid), 'the leader did not become a zombie').toBe(true);
    expect(groupAlive(pid)).toBe(false);
  });

  // A multithreaded process whose leader thread exits keeps the process group alive: /proc shows the leader as Z with
  // num_threads above 1. Python's pthread_exit ends only the main thread, leaving a daemon thread running in the group.
  it.skipIf(process.platform !== 'linux' || spawnSync('python3', ['-c', ''], { stdio: 'ignore' }).status !== 0)('keeps a zombie group leader alive while another thread runs', () => {
    const leader = spawn(
      'python3',
      ['-c', "import ctypes, threading, time\nthreading.Thread(target=lambda: time.sleep(30), daemon=True).start()\ntime.sleep(0.05)\nctypes.CDLL(None).pthread_exit(None)"],
      { detached: true, stdio: 'ignore' },
    );
    children.push(leader);
    const pid = leader.pid as number;
    const registration = registerOwned({ pid, kind: 'test', group: true });
    expect(registration).not.toBeNull();

    const zombieWithThread = () => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return fields[0] === 'Z' && Number(fields[17]) > 1;
      } catch {
        return false;
      }
    };
    try {
      for (let tries = 200; !zombieWithThread() && tries > 0; tries -= 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      expect(zombieWithThread(), 'the leader did not become a zombie with a live thread').toBe(true);

      expect(groupAlive(pid)).toBe(true);
      unregisterOwned(registration);
      expect(listOwned().processes).toEqual([expect.objectContaining({ pid, group: true, state: 'running' })]);
    } finally {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // The group has already ended.
      }
    }
  });

  // The leader is a zombie with no thread left, and it is the only member of its group: the process has ended, so the record is gone.
  it.skipIf(process.platform !== 'linux')('reads a group whose leader is a zombie with no thread and no member as gone', () => {
    const leader = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    children.push(leader);
    const pid = leader.pid as number;
    expect(registerOwned({ pid, kind: 'test', group: true })).not.toBeNull();
    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, state: 'running' })]);

    leader.kill('SIGKILL');
    for (let tries = 100; !isZombie(pid) && tries > 0; tries -= 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    expect(isZombie(pid), 'the leader did not become a zombie').toBe(true);
    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, state: 'gone' })]);
  });

  it.skipIf(process.platform === 'win32')('keeps a group record while its group lives, then removes it at the next registration once the group is gone', async () => {
    const leader = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    children.push(leader);
    const pid = leader.pid as number;
    const registration = registerOwned({ pid, kind: 'test', group: true });
    expect(registration).not.toBeNull();
    const unknown = sleeper();
    writeRecord({ pid: unknown.pid, processStart: null, parentPid: process.pid, parentStart: processStartIdentity(process.pid) });

    unregisterOwned(registration);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ group: true, state: 'running' });

    // The leader is the only member of its group: once it ends, the group is gone and the record reads as gone.
    process.kill(-pid, 'SIGKILL');
    await once(leader, 'exit');
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'gone' });

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();

    const left = listOwned().processes;
    expect(left.find((p: { pid: number }) => p.pid === pid)).toBeUndefined();
    expect(left.find((p: { pid: number }) => p.pid === unknown.pid)).toMatchObject({ state: 'unknown' });
    expect(left.find((p: { pid: number }) => p.pid === next.pid)).toMatchObject({ state: 'running' });
    expect(unknown.exitCode).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('marks a record whose strict start identity differs as gone, and never ends that process', () => {
    const child = sleeper();
    const pid = child.pid as number;
    writeRecord({
      pid,
      processStart: processStartIdentity(pid),
      strictStart: 'a-strict-identity-no-process-has',
      parentPid: process.pid,
      parentStart: processStartIdentity(process.pid),
    });

    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, state: 'gone' })]);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });

  it('marks a record whose pid now belongs to another process as gone, and never ends that process', () => {
    const child = sleeper();
    const pid = child.pid as number;
    writeRecord({
      pid,
      processStart: 'a-start-identity-no-process-has',
      parentPid: process.pid,
      parentStart: processStartIdentity(process.pid),
    });

    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, state: 'gone' })]);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });

  it('removes the record of an ended process at the next registration', async () => {
    const ended = sleeper();
    const endedPid = ended.pid as number;
    expect(registerOwned({ pid: endedPid, kind: 'test', group: false })).not.toBeNull();
    ended.kill();
    await once(ended, 'exit');
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === endedPid)).toMatchObject({ state: 'gone' });

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();
    expect(listOwned().processes.map((p: { pid: number }) => p.pid)).toEqual([next.pid]);
  });

  it('keeps a record of another pid namespace through the next registration, since its pid may name another process there', async () => {
    // A container that shares this state dir has pids of its own: a pid that is free here may be alive there, so only this namespace may sweep it.
    const name = writeRecord({ pid: await deadPid(), pidNamespace: 'pid:[0]', processStart: null, parentPid: process.pid, parentStart: processStartIdentity(process.pid) });

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();
    expect(existsSync(join(registryDir(), name))).toBe(true);
    expect(listOwned().processes.find((p: { id: string }) => p.id === name.slice(0, -'.json'.length))).toMatchObject({ state: 'unknown' });
  });

  it('removes a record of another pid namespace older than 30 days at the next registration, and ends no process', async () => {
    const old = sleeper();
    const name = writeRecord({ pid: old.pid, pidNamespace: 'pid:[0]', processStart: null, parentPid: process.pid, parentStart: processStartIdentity(process.pid), createdAt: daysAgo(31) });

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();
    expect(existsSync(join(registryDir(), name))).toBe(false);
    expect(old.exitCode).toBeNull();
    expect(old.signalCode).toBeNull();
  });

  it('keeps a record written before the namespace field while it is younger than 30 days, and removes it once older', async () => {
    const young = writeRecord({ pid: await deadPid(), pidNamespace: undefined, processStart: null, parentPid: process.pid, parentStart: processStartIdentity(process.pid) });
    const old = writeRecord({ pid: await deadPid(), pidNamespace: undefined, processStart: null, parentPid: process.pid, parentStart: processStartIdentity(process.pid), createdAt: daysAgo(31) });

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();
    expect(existsSync(join(registryDir(), young))).toBe(true);
    expect(existsSync(join(registryDir(), old))).toBe(false);
    expect(listOwned().processes.find((p: { id: string }) => p.id === young.slice(0, -'.json'.length))).toMatchObject({ state: 'unknown' });
  });

  it('judges an old record of another namespace without a valid createdAt by its file time', async () => {
    const shape = { pidNamespace: 'pid:[0]', createdAt: 'not a date', processStart: null, parentPid: process.pid, parentStart: processStartIdentity(process.pid) };
    const stale = writeRecord({ pid: await deadPid(), ...shape });
    utimesSync(join(registryDir(), stale), new Date(daysAgo(31)), new Date(daysAgo(31)));
    const fresh = writeRecord({ pid: await deadPid(), ...shape });

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();
    expect(existsSync(join(registryDir(), stale))).toBe(false);
    expect(existsSync(join(registryDir(), fresh))).toBe(true);
  });

  it('keeps the record of a live process of this namespace through the next registration, as running', () => {
    const live = sleeper();
    expect(registerOwned({ pid: live.pid as number, kind: 'test', group: false })).not.toBeNull();

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === live.pid)).toMatchObject({ state: 'running' });
    expect(live.exitCode).toBeNull();
  });

  it('keeps the records of live pids that another process now holds through the next registration, as gone', () => {
    const held = [sleeper(), sleeper(), sleeper()];
    for (const child of held) {
      writeRecord({ pid: child.pid, processStart: 'a-start-identity-no-process-has', parentPid: process.pid, parentStart: processStartIdentity(process.pid) });
    }

    const next = sleeper();
    expect(registerOwned({ pid: next.pid as number, kind: 'test', group: false })).not.toBeNull();

    const listed = listOwned().processes;
    for (const child of held) {
      expect(listed.find((p: { pid: number }) => p.pid === child.pid)).toMatchObject({ state: 'gone' });
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    }
    expect(listed.find((p: { pid: number }) => p.pid === next.pid)).toMatchObject({ state: 'running' });
  });

  it('skips a broken record and names it in notes', () => {
    mkdirSync(registryDir(), { recursive: true });
    const broken = `${randomUUID()}.json`;
    writeFileSync(join(registryDir(), broken), '{not json');
    const wrongVersion = `${randomUUID()}.json`;
    writeFileSync(join(registryDir(), wrongVersion), JSON.stringify({ version: 2, pid: process.pid }));

    const result = listOwned();
    expect(result.processes).toEqual([]);
    // The notes follow the sorted file names, and the names are random: each skipped record is named once, in either order.
    expect(result.notes).toHaveLength(2);
    expect(result.notes).toEqual(expect.arrayContaining([expect.stringContaining(broken), expect.stringContaining(wrongVersion)]));
  });

  it('lists records with the switch off, and writes nothing with the switch off', () => {
    const child = sleeper();
    const pid = child.pid as number;
    writeRecord({ pid, processStart: processStartIdentity(pid), parentPid: process.pid, parentStart: processStartIdentity(process.pid) });
    delete process.env.OMC_PROCESS_REGISTRY;

    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, state: 'running' })]);

    rmSync(registryDir(), { recursive: true, force: true });
    expect(registerOwned({ pid, kind: 'test', group: false })).toBeNull();
    expect(existsSync(registryDir())).toBe(false);
  });

  it('turns recording on only for OMC_PROCESS_REGISTRY=1, on every platform', () => {
    expect(processRegistryEnabled({})).toBe(false);
    expect(processRegistryEnabled({ OMC_PROCESS_REGISTRY: '0' })).toBe(false);
    expect(processRegistryEnabled({ OMC_PROCESS_REGISTRY: '1' })).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('writes the strict start identity, with the boot id, of a new record', () => {
    const child = sleeper();
    const pid = child.pid as number;
    expect(registerOwned({ pid, kind: 'test', group: false })).not.toBeNull();

    const entry = listOwned().processes.find((p: { pid: number }) => p.pid === pid);
    expect(entry).toMatchObject({ state: 'running', strictStart: expect.stringMatching(/^linux:[^:]+:[1-9]\d*$/), parentStrictStart: expect.any(String), deadlineAt: null });
  });

  it.skipIf(process.platform !== 'darwin')('writes the strict start identity, with the microseconds, of a new record on macOS', () => {
    const child = sleeper();
    const pid = child.pid as number;
    expect(registerOwned({ pid, kind: 'test', group: false })).not.toBeNull();

    const entry = listOwned().processes.find((p: { pid: number }) => p.pid === pid);
    expect(entry).toMatchObject({ state: 'running', strictStart: expect.stringMatching(/^darwin:[1-9]\d*:[1-9]\d*$/) });
  });

  it('writes nothing when the switch is unset', () => {
    delete process.env.OMC_PROCESS_REGISTRY;
    expect(registerOwned({ pid: sleeper().pid as number, kind: 'test', group: false })).toBeNull();
    expect(existsSync(registryDir())).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('marks a live record with a foreign boot id as gone', () => {
    const child = sleeper();
    const pid = child.pid as number;
    writeRecord({ pid, processStart: processStartIdentity(pid), bootId: 'a-boot-that-is-not-this-one', parentPid: process.pid, parentStart: processStartIdentity(process.pid) });

    expect(child.exitCode).toBeNull();
    expect(listOwned().processes).toEqual([expect.objectContaining({ pid, state: 'gone' })]);
  });

  it('returns null and writes no record when the registering process cannot be read', async () => {
    const child = sleeper();
    const parentPid = await deadPid();
    expect(registerOwned({ pid: child.pid as number, kind: 'ask', group: false, parent: { pid: parentPid } })).toBeNull();
    expect(existsSync(registryDir())).toBe(false);
  });

  it('names the given process as the registering process and keeps the ISO deadline', () => {
    const child = sleeper();
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    expect(registerOwned({ pid: child.pid as number, kind: 'ask', group: false, deadlineAt, parent: { pid: process.pid } })).not.toBeNull();

    expect(listOwned().processes).toEqual([expect.objectContaining({ parentPid: process.pid, kind: 'ask', deadlineAt, state: 'running' })]);
  });

  it('returns null and writes no record when the deadline is not an ISO string', () => {
    const child = sleeper();
    expect(registerOwned({ pid: child.pid as number, kind: 'ask', group: false, deadlineAt: 'soon' })).toBeNull();
    expect(existsSync(registryDir())).toBe(false);
  });

  it('does not fail the caller when the record cannot be written', () => {
    const blocker = join(home, 'a-file-not-a-directory');
    writeFileSync(blocker, 'x');
    process.env.OMC_HOME = blocker;

    const child = sleeper();
    let registration: unknown;
    expect(() => {
      registration = registerOwned({ pid: child.pid as number, kind: 'test', group: false });
    }).not.toThrow();
    expect(registration).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('council seat registration', () => {
  let home: string;
  let bin: string;
  let previousHome: string | undefined;
  let previousSwitch: string | undefined;

  const registryDir = () => join(home, 'state', 'processes');
  const seatEnv = () => ({ ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-owned-seat-'));
    bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\nsleep 1\necho answer\nexit 0\n', 'utf8');
    chmodSync(join(bin, 'codex'), 0o755);
    previousHome = process.env.OMC_HOME;
    previousSwitch = process.env.OMC_PROCESS_REGISTRY;
    process.env.OMC_HOME = join(home, 'omc');
    process.env.OMC_PROCESS_REGISTRY = '1';
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    if (previousSwitch === undefined) delete process.env.OMC_PROCESS_REGISTRY;
    else process.env.OMC_PROCESS_REGISTRY = previousSwitch;
    rmSync(home, { recursive: true, force: true });
  });

  it('lists a running seat while it runs, and removes it when it closes', async () => {
    const run = dispatch({ provider: 'codex', prompt: 'hi', cwd: home, env: seatEnv() });
    const deadline = Date.now() + 5_000;
    let seat: { pid: number; kind: string; group: boolean; state: string } | undefined;
    while (!seat && Date.now() < deadline) {
      seat = listOwned().processes.find((p: { kind: string }) => p.kind === 'council');
      if (!seat) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(seat).toMatchObject({ kind: 'council', group: true, state: 'running' });

    const result = await run;
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('answer');
    expect(listOwned().processes.filter((p: { kind: string }) => p.kind === 'council')).toEqual([]);
  });

  it('writes no record for a seat with the switch off', async () => {
    delete process.env.OMC_PROCESS_REGISTRY;
    const result = await dispatch({ provider: 'codex', prompt: 'hi', cwd: home, env: seatEnv() });
    expect(result.ok).toBe(true);
    expect(existsSync(registryDir())).toBe(false);
  });

  it('still runs the seat when the registry cannot be written', async () => {
    const blocker = join(home, 'a-file-not-a-directory');
    writeFileSync(blocker, 'x');
    process.env.OMC_HOME = blocker;
    const result = await dispatch({ provider: 'codex', prompt: 'hi', cwd: home, env: seatEnv() });
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('answer');
  });
});
