// An owner with a hook that left its process group and stays in its session. When that hook sees the owner end, it starts a child in a
// session of its own, without the marker and outside the team paths, and ends itself.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

import { readLinuxProcStat } from '../../scale-up-descendants.js';

const isRunning = (pid: number): boolean => /^[^ZX]$/.test(readLinuxProcStat(pid)?.state ?? 'X');

/** Ends such an owner with `terminate`, and tells how that ended and whether a child of the hook or the hook itself still runs. */
export async function endOwnerOfGroupLeaver(terminate: (ownerPid: number) => Promise<string>): Promise<{ status: string; isLeft: boolean }> {
  const folder = mkdtempSync(join(tmpdir(), 'omc-group-leaver-'));
  const childFile = join(folder, 'child.pid');
  const script = `
    const fs = require('node:fs');
    const ended = () => { try { return /^[ZX]/.test(fs.readFileSync('/proc/' + process.argv[1] + '/stat', 'utf8').split(') ')[1]); } catch { return true; } };
    const timer = setInterval(() => {
      if (!ended()) return;
      clearInterval(timer);
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: '/', env: {}, detached: true, stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
      process.exit();
    }, 1);
  `;
  // With job control, the shell gives the process in the background a group of its own.
  const owner = spawn('bash', ['-c', 'set -m; "$0" -e "$1" $$ & exec sleep 60', process.execPath, script], {
    cwd: tmpdir(), env: { PATH: process.env.PATH }, detached: true, stdio: 'ignore',
  }).pid!;
  const kill = process.kill.bind(process);
  let hook: number | undefined;
  const spied = vi.spyOn(process, 'kill');
  try {
    await vi.waitFor(() => {
      hook = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).split('\n').map((row) => row.trim().split(/\s+/).map(Number))
        .find(([pid, ppid]) => ppid === owner && readLinuxProcStat(pid!)?.pgid === pid)?.[0];
      if (hook === undefined) throw new Error('The hook has not left the group');
    }, { timeout: 10_000 });
    // Once it runs its script it has timers, and sleeps between them.
    await new Promise((resolve) => setTimeout(resolve, 500));
    spied.mockImplementation((pid, signal) => {
      const sent = kill(pid, signal);
      if (pid === -owner && signal === 'SIGKILL') {
        // Time for a hook that runs to react before the next scan.
        const until = Date.now() + 1_500;
        while (!(existsSync(childFile) && !isRunning(hook!)) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      return sent;
    });
    const status = await terminate(owner);
    const child = existsSync(childFile) ? Number(readFileSync(childFile, 'utf8')) : undefined;
    return { status, isLeft: isRunning(hook!) || (child !== undefined && isRunning(child)) };
  } finally {
    spied.mockRestore();
    const child = existsSync(childFile) ? Number(readFileSync(childFile, 'utf8')) : undefined;
    for (const pid of [owner, hook, child]) if (pid !== undefined && isRunning(pid)) kill(pid, 'SIGKILL');
    rmSync(folder, { recursive: true, force: true });
  }
}
