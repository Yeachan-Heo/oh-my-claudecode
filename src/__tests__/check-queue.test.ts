import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCheckSlot, checkQueueSlots, listCheckTickets, toolTicketId } from '../../scripts/lib/check-queue.mjs';

// While `broken` is set, every queue lock attempt reports busy, as a lock left behind by a stuck process does.
const queueLock = vi.hoisted(() => ({ broken: false }));

vi.mock('../../scripts/lib/state-lock.mjs', async (importOriginal) => {
  // @ts-expect-error Local helper module is JavaScript, loaded directly by the tests.
  const actual = await importOriginal<typeof import('../../scripts/lib/state-lock.mjs')>();
  return {
    ...actual,
    withStateFileLockSync: (...args: Parameters<typeof actual.withStateFileLockSync>) =>
      queueLock.broken ? { acquired: false, value: undefined } : actual.withStateFileLockSync(...args),
  };
});

const GIB = 2 ** 30;
const LIB_URL = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'lib', 'check-queue.mjs')).href;
const ENV_KEYS = ['CI', 'OMC_HOME', 'OMC_CHECK_QUEUE', 'OMC_CHECK_QUEUE_SLOTS', 'OMC_CHECK_QUEUE_HELD'] as const;

let saved: Record<string, string | undefined> = {};
let home = '';

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  home = mkdtempSync(join(tmpdir(), 'omc-check-queue-'));
  // A CI variable would make every call bypass the queue; the child processes below inherit this environment.
  delete process.env.CI;
  delete process.env.OMC_CHECK_QUEUE;
  delete process.env.OMC_CHECK_QUEUE_HELD;
  process.env.OMC_HOME = home;
  process.env.OMC_CHECK_QUEUE_SLOTS = '1';
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function pidNamespace(): string | null {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

function linuxStart(pid: number): string | null {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
}

// A holding ticket written by a process that is not this one, as a run of an outer check would leave it.
function writeHoldingTicket(pid: number, start: string | null): void {
  const dir = join(home, 'state', 'check-queue');
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const now = Date.now();
  const ticket = {
    version: 1,
    id,
    state: 'holding',
    label: 'outer',
    cwd: home,
    pid_namespace: pidNamespace(),
    session_id: null,
    agent_id: null,
    tool_use_id: null,
    owner: { pid, start },
    holder: { kind: 'process', pid, start },
    created_at: now,
    granted_at: now,
  };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(ticket));
}

// A tool ticket of call t1 of session s1 that holds its slot through the session process `pid`, as the PreToolUse hook leaves it.
function writeToolHoldingTicket(pid: number, start: string | null): void {
  const dir = join(home, 'state', 'check-queue');
  mkdirSync(dir, { recursive: true });
  const id = toolTicketId('s1', 't1');
  const now = Date.now();
  const ticket = {
    version: 1,
    id,
    state: 'holding',
    label: 'npm',
    cwd: home,
    pid_namespace: pidNamespace(),
    session_id: 's1',
    agent_id: null,
    tool_use_id: 't1',
    owner: { pid: process.pid, start: linuxStart(process.pid) },
    holder: { kind: 'tool', pid, start },
    created_at: now,
    granted_at: now,
  };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(ticket));
}

// A process that acquires the only slot, prints its status and waits until it is killed.
async function startHolder(): Promise<ChildProcess> {
  const script = [
    `const { acquireCheckSlot } = await import(${JSON.stringify(LIB_URL)});`,
    `const slot = await acquireCheckSlot({ command: ['holder'], maxWaitMs: 60000 });`,
    `process.stdout.write(slot.status + '\\n');`,
    `setInterval(() => {}, 1000);`,
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout?.setEncoding('utf8');
  await new Promise<void>((ready, failed) => {
    child.stdout?.on('data', (chunk: string) => {
      output += chunk;
      if (output.includes('\n')) ready();
    });
    child.once('exit', () => failed(new Error(`holder exited early: ${output}`)));
  });
  expect(output.trim()).toBe('acquired');
  return child;
}

describe('checkQueueSlots', () => {
  it('uses OMC_CHECK_QUEUE_SLOTS from 1 to 64, else one slot per 4 cores and per 4 GiB', () => {
    expect(checkQueueSlots({}, 16, 32 * GIB)).toBe(4);
    expect(checkQueueSlots({}, 2, 4 * GIB)).toBe(1);
    expect(checkQueueSlots({ OMC_CHECK_QUEUE_SLOTS: '3' }, 2, 4 * GIB)).toBe(3);
    expect(checkQueueSlots({ OMC_CHECK_QUEUE_SLOTS: '64' }, 2, 4 * GIB)).toBe(64);
    expect(checkQueueSlots({ OMC_CHECK_QUEUE_SLOTS: '0' }, 16, 32 * GIB)).toBe(4);
    expect(checkQueueSlots({ OMC_CHECK_QUEUE_SLOTS: '65' }, 16, 32 * GIB)).toBe(4);
    expect(checkQueueSlots({ OMC_CHECK_QUEUE_SLOTS: 'many' }, 16, 32 * GIB)).toBe(4);
  });
});

describe('acquireCheckSlot', () => {
  it.skipIf(process.platform === 'win32')('bypasses at once when CI is set, even while the slot is taken', async () => {
    const holder = await acquireCheckSlot({ command: ['holder'], maxWaitMs: 1000 });
    expect(holder.status).toBe('acquired');
    process.env.CI = 'true';
    const started = Date.now();
    const slot = await acquireCheckSlot({ command: ['second'], maxWaitMs: 60_000 });
    expect(slot).toMatchObject({ status: 'bypassed', reason: 'CI' });
    expect(Date.now() - started).toBeLessThan(1000);
    holder.release();
  });

  it('bypasses at once when OMC_CHECK_QUEUE_HELD=1 is set', async () => {
    process.env.OMC_CHECK_QUEUE_HELD = '1';
    const slot = await acquireCheckSlot({ command: ['check'], maxWaitMs: 60_000 });
    expect(slot).toMatchObject({ status: 'bypassed', reason: 'held by this session' });
  });

  it.skipIf(process.platform !== 'linux' || process.ppid <= 1)('runs at once when a process above it holds the slot', async () => {
    writeHoldingTicket(process.ppid, linuxStart(process.ppid));
    const started = Date.now();
    const slot = await acquireCheckSlot({ command: ['check'], maxWaitMs: 60_000 });
    expect(slot).toMatchObject({ status: 'bypassed', reason: 'held by this session' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it.skipIf(process.platform !== 'linux')('runs at once for a command that a shell of the holder of a tool slot starts', () => {
    writeToolHoldingTicket(process.pid, linuxStart(process.pid));
    // The session process starts a shell after the grant, and the shell runs `omc queue run`. That command must not wait for the slot its call holds.
    const command = [
      `const { acquireCheckSlot } = await import(${JSON.stringify(LIB_URL)});`,
      `const slot = await acquireCheckSlot({ command: ['omc-queue-run'], maxWaitMs: 3000 });`,
      `process.stdout.write(JSON.stringify({ status: slot.status, reason: slot.reason }));`,
    ].join('\n');
    const shell = [
      `const { spawnSync } = await import('node:child_process');`,
      `const run = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(command)}], { encoding: 'utf8' });`,
      `process.stdout.write(run.stdout);`,
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', shell], { encoding: 'utf8' });
    expect(JSON.parse(result.stdout)).toEqual({ status: 'bypassed', reason: 'held by this session' });
  });

  it.skipIf(process.platform !== 'linux')('a command that the holder of a tool slot did not start still waits for the slot', async () => {
    writeToolHoldingTicket(process.pid, linuxStart(process.pid));
    const slot = await acquireCheckSlot({ command: ['check'], maxWaitMs: 1000 });
    expect(slot).toMatchObject({ status: 'bypassed', reason: 'wait limit reached' });
  });

  it.skipIf(process.platform === 'win32')('lets waiters in the order they came, and never two at once', async () => {
    const order: string[] = [];
    let maxHolding = 0;
    const run = async (name: string): Promise<void> => {
      const slot = await acquireCheckSlot({ command: [name], maxWaitMs: 60_000 });
      expect(slot.status).toBe('acquired');
      order.push(name);
      maxHolding = Math.max(maxHolding, listCheckTickets().holding.length);
      await new Promise((done) => setTimeout(done, 200));
      slot.release();
    };
    await Promise.all([run('first'), run('second'), run('third')]);
    expect(order).toEqual(['first', 'second', 'third']);
    expect(maxHolding).toBe(1);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('lets a waiter in ahead once the holder is killed, within 3 s', async () => {
    const holder = await startHolder();
    const waiting = acquireCheckSlot({ command: ['waiter'], maxWaitMs: 15_000 });
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    const killedAt = Date.now();
    const slot = await waiting;
    expect(slot.status).toBe('acquired');
    expect(Date.now() - killedAt).toBeLessThan(3000);
    slot.release();
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('bypasses on Windows, where the queue is not used', async () => {
    const slot = await acquireCheckSlot({ command: ['check'], maxWaitMs: 60_000 });
    expect(slot).toMatchObject({ status: 'bypassed', reason: 'unsupported platform' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('bypasses and runs when the state directory cannot be written', async () => {
    const dir = join(home, 'state', 'check-queue');
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    try {
      const slot = await acquireCheckSlot({ command: ['check'], cwd: home, maxWaitMs: 60_000 });
      expect(slot.status).toBe('bypassed');
      expect(slot.reason).toMatch(/^error: /);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it.skipIf(process.platform === 'win32')('stops waiting after maxWaitMs and bypasses', async () => {
    const holder = await acquireCheckSlot({ command: ['holder'], maxWaitMs: 1000 });
    const started = Date.now();
    const slot = await acquireCheckSlot({ command: ['late'], maxWaitMs: 3000 });
    const waited = Date.now() - started;
    expect(slot).toMatchObject({ status: 'bypassed', reason: 'wait limit reached' });
    expect(waited).toBeGreaterThanOrEqual(2900);
    expect(waited).toBeLessThan(5000);
    expect(listCheckTickets().waiting).toHaveLength(0);
    holder.release();
  }, 20_000);

  it.skipIf(process.platform === 'win32')('leaves the slot to the holder and removes its own ticket when aborted', async () => {
    const holder = await acquireCheckSlot({ command: ['holder'], maxWaitMs: 1000 });
    const controller = new AbortController();
    const first = acquireCheckSlot({ command: ['vitest'], cwd: home, signal: controller.signal, maxWaitMs: 60_000 });
    const second = acquireCheckSlot({ command: ['tsc'], cwd: home, signal: controller.signal, maxWaitMs: 60_000 });
    await vi.waitFor(() => expect(listCheckTickets().waiting).toHaveLength(2));
    const list = listCheckTickets();
    expect(list.slots).toBe(1);
    expect(list.holding.map((t) => t.label)).toEqual(['holder']);
    expect(list.waiting.map((t) => t.label)).toEqual(['vitest', 'tsc']);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(listCheckTickets().waiting).toHaveLength(0);
    holder.release();
  });

  it.skipIf(process.platform === 'win32')('starts without a slot once the queue lock stays busy for 30 s after the ticket is written', async () => {
    const holder = await acquireCheckSlot({ command: ['holder'], maxWaitMs: 1000 });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      let finished = false;
      const waiter = acquireCheckSlot({ command: ['waiter'], maxWaitMs: 600_000 }).finally(() => {
        finished = true;
      });
      await vi.waitFor(() => expect(listCheckTickets().waiting).toHaveLength(1));
      queueLock.broken = true;
      // The next poll starts the busy spell at most 2 s after the lock breaks, so 32 s of breakage always reaches 30 s of it.
      await vi.advanceTimersByTimeAsync(26_000);
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await waiter).toMatchObject({
        status: 'bypassed',
        reason: 'error: The check queue lock stayed busy for 30 s.',
      });
      queueLock.broken = false;
      expect(listCheckTickets().waiting).toHaveLength(0);
      holder.release();
    } finally {
      queueLock.broken = false;
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === 'win32')('keeps waiting through busy spells shorter than 30 s, each separated by a poll that gets the lock', async () => {
    const holder = await acquireCheckSlot({ command: ['holder'], maxWaitMs: 1000 });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      let finished = false;
      const waiter = acquireCheckSlot({ command: ['waiter'], maxWaitMs: 600_000 }).finally(() => {
        finished = true;
      });
      await vi.waitFor(() => expect(listCheckTickets().waiting).toHaveLength(1));
      // Each spell is 20 s, so together they pass 30 s; the poll in between resets the count.
      queueLock.broken = true;
      await vi.advanceTimersByTimeAsync(20_000);
      queueLock.broken = false;
      await vi.advanceTimersByTimeAsync(4_000);
      queueLock.broken = true;
      await vi.advanceTimersByTimeAsync(20_000);
      queueLock.broken = false;
      expect(finished).toBe(false);
      holder.release();
      await vi.advanceTimersByTimeAsync(4_000);
      const slot = await waiter;
      expect(slot.status).toBe('acquired');
      slot.release();
    } finally {
      queueLock.broken = false;
      vi.useRealTimers();
    }
  });
});
