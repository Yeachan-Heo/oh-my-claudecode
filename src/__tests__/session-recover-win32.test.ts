import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const loadLib = () => import(pathToFileURL(join(REPO, 'scripts', 'lib', 'session-recover.mjs')).href);

/** The start time as processInfo reports it: `ps` form, UTC, single spaces. */
const START_FORMAT = /^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
/** PowerShell starts in seconds on a loaded runner; the tests below each run one or more PowerShell calls. */
const PS_TEST_TIMEOUT_MS = 30_000;

function sleeper(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
}

function started(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
}

// Real processes on a real Windows runner: Win32_Process answers for them, no stub table. Skipped elsewhere.
describe.skipIf(process.platform !== 'win32')('session recovery on Windows (Win32_Process)', () => {
  it('processInfo reads a live child: its parent is this process, its start is a ps-style UTC time, its command line is there', async () => {
    const lib = await loadLib();
    const child = sleeper();
    try {
      await started(child);
      const info = lib.processInfo(child.pid);
      expect(info.ppid).toBe(process.pid);
      expect(info.start).toMatch(START_FORMAT);
      expect(info.args).toContain('setTimeout');
    } finally {
      child.kill();
    }
  }, PS_TEST_TIMEOUT_MS);

  it('processInfo returns null for a pid that is not in the process table', async () => {
    const lib = await loadLib();
    expect(lib.processInfo(2147483000)).toBeNull();
  }, PS_TEST_TIMEOUT_MS);

  it('hostAlive judges the recorded host by pid and start time: the same start is alive, another start is gone, an unreadable one is unknown', async () => {
    const lib = await loadLib();
    const child = sleeper();
    try {
      await started(child);
      const start = lib.processInfo(child.pid).start;
      const base = { hostPid: child.pid, machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
      expect(lib.hostAlive({ ...base, hostStart: start })).toBe(true);
      expect(lib.hostAlive({ ...base, hostStart: 'Mon Dec 21 08:00:00 2026' })).toBe(false);
      expect(lib.hostAlive({ ...base, hostStart: 'Dienstag' })).toBe(null);
    } finally {
      child.kill();
    }
  }, PS_TEST_TIMEOUT_MS);

  it('hostProcess does not link a child to a parent pid that started after it, since Windows reuses pids', async () => {
    const lib = await loadLib();
    const hook = { ppid: 400, start: 'Tue Dec 22 10:00:00 2026', args: 'node.exe run.cjs session-start.mjs' };
    const claude = (start: string) => ({ ppid: 0, start, args: 'C:\\Users\\u\\AppData\\Roaming\\npm\\claude.exe --resume x' });
    const reused: Record<number, { ppid: number; start: string; args: string }> = { 500: hook, 400: claude('Tue Dec 22 11:00:00 2026') };
    expect(lib.hostProcess(500, (pid: number) => reused[pid] ?? null)).toBeNull();
    const parent: Record<number, { ppid: number; start: string; args: string }> = { 500: hook, 400: claude('Tue Dec 22 09:00:00 2026'), 0: { ppid: 0, start: 'Tue Dec 22 08:00:00 2026', args: 'System Idle Process' } };
    expect(lib.hostProcess(500, (pid: number) => parent[pid] ?? null)).toEqual({ pid: 400, start: 'Tue Dec 22 09:00:00 2026' });
  });

  it('isClaudeHost names claude.exe and node or bun running claude-code/cli.js from a Windows path, quoted or not', async () => {
    const lib = await loadLib();
    expect(lib.isClaudeHost('C:\\Users\\u\\.local\\bin\\claude.exe --resume abc')).toBe(true);
    expect(lib.isClaudeHost('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" --resume abc')).toBe(true);
    expect(lib.isClaudeHost('C:\\Windows\\System32\\cmd.exe /d /s /c "claude.exe --resume abc"')).toBe(false);
    expect(lib.isClaudeHost('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\mcp.js"')).toBe(false);
  });
});
