// Regression: unreadable /proc/<pid>/cwd must not make a setsid hook unrelated.
// Only a vanished process, another user, or a permanently denied unrelated process may be ruled out.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  cwdOnce: new Set<number>(),
  cwdAlways: new Set<number>(),
  cwdDenied: new Set<number>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realReadlinkSync = actual.readlinkSync;
  return {
    ...actual,
    readlinkSync: ((...args: Parameters<typeof realReadlinkSync>) => {
      const match = /^\/proc\/(\d+)\/cwd$/.exec(String(args[0]));
      if (match) {
        const pid = Number(match[1]);
        if (fault.cwdOnce.delete(pid)) {
          throw Object.assign(new Error('EIO: simulated /proc cwd read failure'), { code: 'EIO' });
        }
        if (fault.cwdAlways.has(pid)) {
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

import { inspectScaleUpDescendants, readLinuxProcStat } from '../scale-up-descendants.js';

const children: ChildProcess[] = [];
const dirs: string[] = [];

function track(child: ChildProcess): number {
  children.push(child);
  if (!child.pid) throw new Error('process did not start');
  return child.pid;
}

function testStartIdentity(): string {
  const stat = readLinuxProcStat(process.pid);
  if (!stat) throw new Error('test process stat unavailable');
  return `linux:${stat.startTicks}`;
}

/** Scans until one scan is conclusive: on a busy machine some process can exit during every pass, which proves nothing. */
async function inspectSettled(marker: string, root: string): Promise<ReturnType<typeof inspectScaleUpDescendants>> {
  return vi.waitFor(() => {
    const state = inspectScaleUpDescendants(marker, testStartIdentity(), undefined, 'scale_up', [], [root]);
    expect(state).not.toMatchObject({ reason: 'proc_entries_changing' });
    return state;
  }, { timeout: 5_000 });
}

async function waitForSessionLeader(pid: number): Promise<void> {
  await vi.waitFor(() => {
    const stat = readLinuxProcStat(pid);
    expect(stat).toMatchObject({ session: pid, tty: 0 });
    expect(stat?.state).not.toMatch(/^[ZX]$/);
  }, { timeout: 5_000 });
}

async function killProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  try {
    if (child.pid && readLinuxProcStat(child.pid)?.pgid === child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    // already gone
  }
  await exit;
}

afterEach(async () => {
  fault.cwdOnce.clear();
  fault.cwdAlways.clear();
  fault.cwdDenied.clear();
  await Promise.all(children.splice(0).map(killProcess));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('unreadable /proc cwd of scale-up descendants', () => {
  it('retries a setsid hook whose cwd read fails once with EIO', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-cwd-once-'));
    dirs.push(root);
    const hook = spawn('setsid', ['env', '-i', '/bin/sleep', '60'], { cwd: root, stdio: 'ignore' });
    const pid = track(hook);
    await waitForSessionLeader(pid);
    await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).toBe(''), { timeout: 5_000 });
    expect(readlinkSync(`/proc/${pid}/cwd`)).toBe(root);

    fault.cwdOnce.add(pid);
    const state = inspectScaleUpDescendants(
      `scale-up-cwd-once-${process.pid}`, testStartIdentity(), undefined, 'scale_up', [], [root],
    );
    expect(state).toMatchObject({ status: 'unknown', pids: expect.arrayContaining([pid]) });
  });

  it('stays unknown when a live setsid hook cwd read fails persistently with EIO', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-cwd-eio-'));
    dirs.push(root);
    const hook = spawn('setsid', ['env', '-i', '/bin/sleep', '60'], { cwd: root, stdio: 'ignore' });
    const pid = track(hook);
    await waitForSessionLeader(pid);
    await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).toBe(''), { timeout: 5_000 });

    fault.cwdAlways.add(pid);
    const state = inspectScaleUpDescendants(
      `scale-up-cwd-eio-${process.pid}`, testStartIdentity(), undefined, 'scale_up', [], [root],
    );
    expect(state).toMatchObject({
      status: 'unknown',
      pids: expect.arrayContaining([pid]),
      reason: `proc_cwd_unreadable:${pid}`,
    });
  });

  it('rules out an unrelated process whose cwd is permanently denied', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-cwd-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'omc-cwd-unrelated-'));
    dirs.push(root, outside);
    const unrelated = spawn('/bin/sleep', ['60'], { cwd: outside, stdio: 'ignore', detached: true });
    const pid = track(unrelated);
    await waitForSessionLeader(pid);

    fault.cwdDenied.add(pid);
    const state = await inspectSettled(`scale-up-cwd-denied-${process.pid}`, root);
    expect(state).toEqual({ status: 'stopped' });
  });

  it('does not hold on a terminal process whose cwd read fails with EIO', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-cwd-terminal-'));
    dirs.push(root);
    const pidFile = join(root, 'terminal.pid');
    const terminal = spawn('script', [
      '-qec',
      `echo $$ > '${pidFile}'; exec env -i '${process.execPath}' -e 'setInterval(() => {}, 1000)'`,
      '/dev/null',
    ], { cwd: root, stdio: 'ignore' });
    track(terminal);
    let pid = 0;
    await vi.waitFor(() => {
      pid = Number(readFileSync(pidFile, 'utf8').trim());
      const stat = pid > 0 ? readLinuxProcStat(pid) : null;
      expect(stat).not.toBeNull();
      expect(stat?.tty).not.toBe(0);
      expect(stat?.state).not.toMatch(/^[ZX]$/);
    }, { timeout: 5_000 });

    fault.cwdAlways.add(pid);
    const state = await inspectSettled(`scale-up-cwd-terminal-${process.pid}`, root);
    expect(state).toEqual({ status: 'stopped' });
    expect(readLinuxProcStat(pid)?.state).not.toMatch(/^[ZX]$/);
  });
});
