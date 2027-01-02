// The helper that ends an owner tree on Windows, run by the real PowerShell with real processes.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';

import { runWindowsOwnerTreeTermination, windowsOwnerTreeTerminationScript } from '../runtime-owner-process-tree-windows.js';

describe.runIf(process.platform === 'win32')('the helper that ends an owner tree on Windows', () => {
  const pids: number[] = [];
  afterEach(() => {
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It has ended.
      }
    }
  });

  const powershell = (script: string) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
  const isRunning = (pid: number): boolean => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  /** A process with a child. It prints a line for every line that it reads, which it cannot do while it is suspended. */
  async function startTree(): Promise<{ parent: ChildProcess; child: number; target: { pid: number; startTicks: string } }> {
    const parent = spawn(process.execPath, ['-e', `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log(child.pid);
      process.stdin.on('data', () => console.log('runs'));
    `], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    pids.push(parent.pid!);
    const child = Number(String((await once(parent.stdout!, 'data'))[0]).trim());
    pids.push(child);
    const startTicks = powershell(`[string](Get-Process -Id ${parent.pid}).StartTime.ToUniversalTime().Ticks`).stdout.trim();
    expect(startTicks).toMatch(/^[1-9]\d*$/);
    return { parent, child, target: { pid: parent.pid!, startTicks } };
  }

  it('ends a process and its child', async () => {
    const { child, target } = await startTree();
    await expect(runWindowsOwnerTreeTermination([target], 60_000)).resolves.toBe('terminated');
    expect([target.pid, child].filter(isRunning)).toEqual([]);
  }, 90_000);

  it.each(['the process', 'its child'])('ends nothing when Windows does not suspend %s', async (refused) => {
    const { parent, child, target } = await startTree();
    const script = windowsOwnerTreeTerminationScript([target], Date.now() + 60_000);
    const call = 'NtSuspendProcess(p.Handle)';
    expect(script.split(call)).toHaveLength(2);
    const { status, stderr } = powershell(script.replace(call, `(p.Id == ${refused === 'its child' ? child : target.pid} ? -1 : ${call})`));
    expect(status, stderr).toBe(6);
    expect([target.pid, child].filter(isRunning)).toEqual([target.pid, child]);
    const answer = once(parent.stdout!, 'data');
    parent.stdin!.write('go on\n');
    expect(String((await answer)[0]).trim()).toBe('runs');
  }, 90_000);

  const look = 'if ($p.HasExited) { continue }';

  it.each(['the process', 'its child', 'the process table'])('ends nothing when %s cannot be read', async (unreadable) => {
    const { parent, child, target } = await startTree();
    const script = windowsOwnerTreeTerminationScript([target], Date.now() + 60_000);
    expect(script.split(look)).toHaveLength(3);
    expect(script.split('Get-CimInstance Win32_Process')).toHaveLength(2);
    const { status, stderr } = powershell(unreadable === 'the process table'
      ? script.replace('Get-CimInstance Win32_Process', 'Get-CimInstance Win32_NoSuchClass')
      : script.replaceAll(look, () => `if ($p.Id -eq ${unreadable === 'its child' ? child : target.pid}) { throw 'Access is denied' }; ${look}`));
    expect(status, stderr).toBe(6);
    expect([target.pid, child].filter(isRunning)).toEqual([target.pid, child]);
    const answer = once(parent.stdout!, 'data');
    parent.stdin!.write('go on\n');
    expect(String((await answer)[0]).trim()).toBe('runs');
  }, 90_000);

  it('goes on when a child ends while it is read', async () => {
    const { child, target } = await startTree();
    const script = windowsOwnerTreeTerminationScript([target], Date.now() + 60_000);
    const { status, stderr } = powershell(script.replaceAll(look, () => `if ($p.Id -eq ${child}) { $p.Kill(); $p.WaitForExit(); throw 'It has ended' }; ${look}`));
    expect(status, stderr).toBe(0);
    expect([target.pid, child].filter(isRunning)).toEqual([]);
  }, 90_000);
});
