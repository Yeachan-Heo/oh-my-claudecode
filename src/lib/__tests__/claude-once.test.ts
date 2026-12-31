import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { runClaudeOnce } from '../claude-once.js';

// spawn is a spy that calls the real function unless a test sets its implementation.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const env = (): NodeJS.ProcessEnv => ({ ...process.env });

describe('runClaudeOnce', () => {
  it('reports timedOut when the program is still running at the time limit', async () => {
    const started = Date.now();
    const result = await runClaudeOnce({
      file: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      env: env(),
      input: '',
      timeoutMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('gives the exit code of a program that exits before it reads stdin', async () => {
    const result = await runClaudeOnce({
      file: process.execPath,
      args: ['-e', 'process.exit(7)'],
      env: env(),
      input: 'x'.repeat(1 << 20),
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ code: 7, signal: null, timedOut: false });
  });

  it('writes stdin to the child and collects its stdout and stderr', async () => {
    const result = await runClaudeOnce({
      file: process.execPath,
      args: ['-e', "process.stdin.pipe(process.stdout); process.stderr.write('warn')"],
      env: env(),
      input: 'hello',
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ code: 0, stdout: 'hello', stderr: 'warn', timedOut: false });
  });

  it('rejects when the program cannot be started', async () => {
    await expect(
      runClaudeOnce({ file: join(tmpdir(), 'omc-no-such-program'), args: [], env: env(), input: '', timeoutMs: 10_000 }),
    ).rejects.toThrow(/ENOENT/);
  });

  it('rejects with the spawn error when the process runs out of file descriptors', async () => {
    const error = Object.assign(new Error('spawn node EMFILE'), { code: 'EMFILE' });
    vi.mocked(spawn).mockImplementationOnce(() => {
      // Like spawn under EMFILE: no stdio streams, and the error arrives on the next tick.
      const child = new EventEmitter();
      process.nextTick(() => child.emit('error', error));
      return child as unknown as ChildProcess;
    });
    await expect(
      runClaudeOnce({ file: process.execPath, args: [], env: env(), input: 'x', timeoutMs: 10_000 }),
    ).rejects.toBe(error);
  });

  it.skipIf(process.platform === 'win32')('kills the whole process group at the time limit when ownGroup is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-once-'));
    const pidFile = join(dir, 'child.pid');
    try {
      const program = [
        "const { spawn } = require('child_process');",
        "const fs = require('fs');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        'fs.writeFileSync(process.env.OMC_TEST_CHILD_PID_FILE, String(child.pid));',
        'setInterval(() => {}, 1000);',
      ].join(' ');
      const result = await runClaudeOnce({
        file: process.execPath,
        args: ['-e', program],
        env: { ...env(), OMC_TEST_CHILD_PID_FILE: pidFile },
        input: '',
        timeoutMs: 5_000,
        ownGroup: true,
      });
      expect(result.timedOut).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(Number.isInteger(pid)).toBe(true);
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
