/**
 * Stopping an adapter. On Windows the adapter runs under cmd.exe (shell: true), so a kill of that shell alone leaves the adapter running:
 * the whole tree is ended with taskkill /T /F, and the plain kill is only the fallback. The platform and the taskkill spawn are injected,
 * so the Windows branch is tested on any host; no process is signalled.
 */
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { signalAdapter } from '../client.js';

function fakeShell(pid: number) {
  return { pid, kill: vi.fn() };
}

function fakeKiller() {
  return new EventEmitter();
}

describe('signalAdapter on Windows', () => {
  it('ends the whole tree with taskkill, and does not kill the shell while taskkill runs', () => {
    const shell = fakeShell(4242);
    const killer = fakeKiller();
    const spawnTaskkill = vi.fn(() => killer as unknown as ChildProcess);

    signalAdapter(shell as unknown as ChildProcess, 'SIGTERM', 'win32', spawnTaskkill);

    expect(spawnTaskkill).toHaveBeenCalledWith(4242);
    expect(shell.kill).not.toHaveBeenCalled();
    killer.emit('exit', 0);
    expect(shell.kill).not.toHaveBeenCalled();
  });

  it('falls back to the plain kill of the shell when taskkill exits with an error', () => {
    const shell = fakeShell(4242);
    const killer = fakeKiller();
    const spawnTaskkill = vi.fn(() => killer as unknown as ChildProcess);

    signalAdapter(shell as unknown as ChildProcess, 'SIGKILL', 'win32', spawnTaskkill);
    expect(spawnTaskkill).toHaveBeenCalledWith(4242);
    killer.emit('exit', 128);

    expect(shell.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('falls back to the plain kill of the shell when taskkill cannot start', () => {
    const shell = fakeShell(4242);
    const killer = fakeKiller();
    const spawnTaskkill = vi.fn(() => killer as unknown as ChildProcess);

    signalAdapter(shell as unknown as ChildProcess, 'SIGTERM', 'win32', spawnTaskkill);
    expect(spawnTaskkill).toHaveBeenCalledWith(4242);
    killer.emit('error', new Error('spawn taskkill ENOENT'));

    expect(shell.kill).toHaveBeenCalledWith('SIGTERM');
  });
});
