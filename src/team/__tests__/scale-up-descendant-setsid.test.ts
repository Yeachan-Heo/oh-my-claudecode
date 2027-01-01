// Regression: a Git hook started with `setsid env -i` leaves both the inherited marker and
// the recorded process group. The fence must still wait for it, release after it exits, and
// not block on unrelated processes.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  inspectScaleUpDescendants, readLinuxProcStat, SCALE_UP_DESCENDANT_ENV_KEY,
} from '../scale-up-descendants.js';
import { decideDeadOwnerActiveFences } from '../runtime-owner-shutdown.js';

const children: ChildProcess[] = [];
const dirs: string[] = [];

function testStartIdentity(): string {
  const stat = readLinuxProcStat(process.pid);
  if (!stat) throw new Error('test process stat unavailable');
  return `linux:${stat.startTicks}`;
}

function track(child: ChildProcess): number {
  children.push(child);
  if (!child.pid) throw new Error('process did not start');
  return child.pid;
}

async function waitForSessionLeader(pid: number): Promise<void> {
  await vi.waitFor(() => {
    const stat = readLinuxProcStat(pid);
    expect(stat).not.toBeNull();
    expect(stat!.session).toBe(pid);
  }, { timeout: 5_000 });
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  try {
    const stat = child.pid ? readLinuxProcStat(child.pid) : null;
    if (child.pid && stat && stat.pgid === child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    // already gone
  }
  await exit;
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(killProcessTree));
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

describe('a setsid hook that clears its environment', () => {
  it.skipIf(process.platform !== 'linux')(
    'blocks release while it runs, releases after it exits, and ignores unrelated processes',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-setsid-hook-'));
      const outside = mkdtempSync(join(tmpdir(), 'omc-setsid-other-'));
      dirs.push(root, outside);
      const start = testStartIdentity();
      const marker = `scale-up-setsid-${process.pid}`;
      const now = new Date().toISOString();
      const config = (processRoots?: string[]) => ({
        active_scale_up: {
          operation_id: 'setsid', phase: 'effects' as const, pid: 2_147_483_647, process_started_at: start,
          descendant_marker: marker, process_groups: [], ...(processRoots ? { operation_roots: processRoots } : {}),
          state_revision: 1, created_at: now, updated_at: now,
        },
        leader_cwd: root,
      });
      const owner = { epoch: 1, nonce: 'owner', pid: 2_147_483_647, process_started_at: start };

      // The hook-like process runs in the repository root and has an empty environment.
      const hook = spawn('setsid', ['env', '-i', '/bin/sleep', '60'], { cwd: root, stdio: 'ignore' });
      const hookPid = track(hook);
      await waitForSessionLeader(hookPid);
      expect(readlinkSync(`/proc/${hookPid}/cwd`)).toBe(root);
      await vi.waitFor(() => {
        expect(readFileSync(`/proc/${hookPid}/environ`, 'utf8')).toBe('');
      }, { timeout: 5_000 });

      // Unrelated processes: a child in the repository group, and a detached one outside it.
      const unrelated = spawn('/bin/sleep', ['60'], { cwd: root, stdio: 'ignore' });
      track(unrelated);
      const detached = spawn('/bin/sleep', ['60'], { cwd: outside, stdio: 'ignore', detached: true });
      track(detached);
      await vi.waitFor(() => expect(readLinuxProcStat(unrelated.pid!)).not.toBeNull(), { timeout: 5_000 });
      await vi.waitFor(() => expect(readLinuxProcStat(detached.pid!)).not.toBeNull(), { timeout: 5_000 });

      const blocked = decideDeadOwnerActiveFences(config(), owner);
      expect(blocked.block.active_scale_up).toBe(true);
      expect(blocked.release.active_scale_up).toBe(false);
      expect(decideDeadOwnerActiveFences(config([root]), owner).block.active_scale_up).toBe(true);
      expect(inspectScaleUpDescendants(marker, start, undefined, 'scale_up', [], [root]))
        .toMatchObject({ status: 'unknown', pids: expect.arrayContaining([hookPid]) });

      // A marker-preserving new-session process is still recognized by the environment marker.
      const keeps = spawn('setsid', ['/bin/sleep', '60'], {
        cwd: root, stdio: 'ignore',
        env: { ...process.env, [SCALE_UP_DESCENDANT_ENV_KEY]: marker },
      });
      const keepsPid = track(keeps);
      await vi.waitFor(() => {
        expect(inspectScaleUpDescendants(marker, start, undefined, 'scale_up', [], [root]))
          .toEqual({ status: 'alive', pids: [keepsPid] });
      }, { timeout: 5_000 });
      await killProcessTree(keeps);

      // The fence releases once the hook is gone, despite the unrelated processes still running.
      await killProcessTree(hook);
      await vi.waitFor(() => {
        const decision = decideDeadOwnerActiveFences(config(), owner);
        expect(decision.release.active_scale_up).toBe(true);
        expect(decision.block.active_scale_up).toBe(false);
      }, { timeout: 10_000 });
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'ignores a terminal opened in the repository and a program it started in a new session',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-setsid-terminal-'));
      dirs.push(root);
      const pidFile = join(root, 'detached.pid');
      // script(1) gives the shell a terminal; setsid --wait keeps the shell as the parent of the detached program.
      const terminal = spawn('script', ['-qec', `setsid --wait sh -c 'echo $$ > ${pidFile}; exec sleep 60'; :`, '/dev/null'], {
        cwd: root, stdio: ['pipe', 'ignore', 'ignore'], detached: true,
      });
      track(terminal);
      let detachedPid = 0;
      await vi.waitFor(() => {
        detachedPid = Number(readFileSync(pidFile, 'utf8'));
        expect(readLinuxProcStat(detachedPid)).toMatchObject({ session: detachedPid, tty: 0 });
      }, { timeout: 5_000 });
      try {
        const shellPid = readLinuxProcStat(readLinuxProcStat(detachedPid)!.ppid)!.session;
        expect(readLinuxProcStat(shellPid)).toMatchObject({ session: shellPid });
        expect(readLinuxProcStat(shellPid)!.tty).not.toBe(0);
        const state = inspectScaleUpDescendants(
          `scale-up-terminal-${process.pid}`, testStartIdentity(), undefined, 'scale_up', [], [root],
        );
        const pids = 'pids' in state ? state.pids ?? [] : [];
        expect(pids).not.toContain(shellPid);
        expect(pids).not.toContain(detachedPid);
      } finally {
        process.kill(detachedPid, 'SIGKILL');
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'blocks on an orphaned hook that took a terminal of its own',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-setsid-pty-'));
      dirs.push(root);
      const pidFile = join(root, 'hook.pid');
      // The hook holds both ends of the terminal, so it stays open after the parent has exited.
      const parent = spawn('python3', ['-c', `
import fcntl, os, termios
ends = os.openpty()
if os.fork(): os._exit(0)
os.setsid()
fcntl.ioctl(ends[1], termios.TIOCSCTTY, 0)
for end in ends: os.set_inheritable(end, True)
with open('hook.pid', 'w') as file: file.write(str(os.getpid()))
os.execve('/bin/sleep', ['sleep', '60'], {})
`], { cwd: root, stdio: 'ignore' });
      track(parent);
      let hookPid = 0;
      await vi.waitFor(() => {
        hookPid = Number(readFileSync(pidFile, 'utf8'));
        expect(readFileSync(`/proc/${hookPid}/environ`, 'utf8')).toBe('');
        expect(readLinuxProcStat(hookPid)).toMatchObject({ session: hookPid });
      }, { timeout: 5_000 });
      try {
        expect(readLinuxProcStat(hookPid)!.tty).not.toBe(0);
        expect(inspectScaleUpDescendants(`scale-up-pty-${process.pid}`, testStartIdentity(), undefined, 'scale_up', [], [root]))
          .toMatchObject({ status: 'unknown', pids: expect.arrayContaining([hookPid]) });
      } finally {
        process.kill(hookPid, 'SIGKILL');
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'blocks on a hook whose session leader has exited',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-setsid-orphan-'));
      dirs.push(root);
      const pidFile = join(root, 'orphan.pid');
      const leader = spawn('setsid', ['env', '-i', '/bin/sh', '-c', `/bin/sleep 60 & echo $! > ${pidFile}`], { cwd: root, stdio: 'ignore' });
      track(leader);
      await new Promise<void>((done) => leader.once('exit', () => done()));
      const orphan = Number(readFileSync(pidFile, 'utf8'));
      try {
        expect(inspectScaleUpDescendants(`scale-up-orphan-${process.pid}`, testStartIdentity(), undefined, 'scale_up', [], [root]))
          .toMatchObject({ status: 'unknown', pids: expect.arrayContaining([orphan]) });
      } finally {
        process.kill(orphan, 'SIGKILL');
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'does not fail closed for unrelated processes with no surviving hook',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-setsid-clean-'));
      const outside = mkdtempSync(join(tmpdir(), 'omc-setsid-unrelated-'));
      dirs.push(root, outside);
      const start = testStartIdentity();
      const marker = `scale-up-clean-${process.pid}`;
      const now = new Date().toISOString();
      const record = {
        operation_id: 'clean', phase: 'effects' as const, pid: 2_147_483_647, process_started_at: start,
        descendant_marker: marker, process_groups: [], operation_roots: [root],
        state_revision: 1, created_at: now, updated_at: now,
      };
      const owner = { epoch: 1, nonce: 'owner', pid: 2_147_483_647, process_started_at: start };

      const unrelated = spawn('/bin/sleep', ['60'], { cwd: root, stdio: 'ignore' });
      track(unrelated);
      const detached = spawn('/bin/sleep', ['60'], { cwd: outside, stdio: 'ignore', detached: true });
      track(detached);
      await vi.waitFor(() => expect(readLinuxProcStat(detached.pid!)).not.toBeNull(), { timeout: 5_000 });

      await vi.waitFor(() => {
        expect(inspectScaleUpDescendants(marker, start, undefined, 'scale_up', [], [root]))
          .toEqual({ status: 'stopped' });
        const decision = decideDeadOwnerActiveFences({ active_scale_up: record, leader_cwd: root }, owner);
        expect(decision.release.active_scale_up).toBe(true);
        expect(decision.block.active_scale_up).toBe(false);
      }, { timeout: 10_000 });
    },
  );
});
