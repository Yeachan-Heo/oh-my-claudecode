import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const loadLib = () => import(pathToFileURL(join(REPO, 'scripts', 'lib', 'session-recover.mjs')).href);

/** The start time as processInfo reports it: `ps` form, UTC, single spaces. */
const START_FORMAT = /^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
/** PowerShell starts in seconds on a loaded runner; the tests below each run one or more PowerShell calls. */
const PS_TEST_TIMEOUT_MS = 30_000;

/** Polls `read` until it returns a value (not undefined); throws when the time is up. A read that fails counts as not yet. */
async function waitFor<T>(read: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value: T | undefined;
    try {
      value = read();
    } catch {
      value = undefined;
    }
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the host reader');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function sleeper(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
}

function started(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
}

/** A stand-in for the claude host: a node process whose command line names claude-code/cli.js, as the real host does. */
function fakeClaude(base: string, args: string[] = []): ChildProcess {
  const cli = join(base, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, 'setTimeout(() => {}, 60000);');
  return spawn(process.execPath, [cli, ...args], { stdio: 'ignore', windowsHide: true });
}

/** The omc state roots the recover index lists under a state dir: recordProject writes one row per root. Unparsable lines are skipped. */
function indexedOmcRoots(stateDir: string): string[] {
  const index = join(stateDir, 'recover', 'projects.jsonl');
  if (!existsSync(index)) return [];
  const found: string[] = [];
  for (const line of readFileSync(index, 'utf-8').split('\n')) {
    try {
      const omcRoot = JSON.parse(line)?.omcRoot;
      if (typeof omcRoot === 'string') found.push(omcRoot);
    } catch {
      // a line still being written
    }
  }
  return found;
}

/** The recover record of session `sid` in the state roots the index lists; undefined while none exists. */
function recordUnder(stateDir: string, sid: string): Record<string, unknown> | undefined {
  for (const omcRoot of indexedOmcRoots(stateDir)) {
    const path = join(omcRoot, 'state', 'sessions', sid, 'recover.json');
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf-8'));
  }
  return undefined;
}

/** The state dir, its recover index and each record the index names, as they are on disk. Printed when the host never lands in a record. */
function stateDump(stateDir: string, sid: string): string {
  const index = join(stateDir, 'recover', 'projects.jsonl');
  const lines = [`state dir ${stateDir}`, `index ${index}: ${existsSync(index) ? readFileSync(index, 'utf-8') : '(missing)'}`];
  for (const omcRoot of indexedOmcRoots(stateDir)) {
    const path = join(omcRoot, 'state', 'sessions', sid, 'recover.json');
    lines.push(`record ${path}: ${existsSync(path) ? readFileSync(path, 'utf-8') : '(missing)'}`);
  }
  return lines.join('\n');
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
    expect(() => lib.hostProcess(500, (pid: number) => reused[pid] ?? null)).toThrow();
    const parent: Record<number, { ppid: number; start: string; args: string }> = { 500: hook, 400: claude('Tue Dec 22 09:00:00 2026'), 0: { ppid: 0, start: 'Tue Dec 22 08:00:00 2026', args: 'System Idle Process' } };
    expect(lib.hostProcess(500, (pid: number) => parent[pid] ?? null)).toEqual({ pid: 400, start: 'Tue Dec 22 09:00:00 2026' });
  });

  it('hostProcess gives null for a complete chain with no claude host: the chain ends at pid 0', async () => {
    const lib = await loadLib();
    const chain: Record<number, { ppid: number; start: string; args: string }> = {
      500: { ppid: 400, start: 'Tue Dec 22 10:00:00 2026', args: 'node.exe run.cjs session-start.mjs' },
      400: { ppid: 0, start: 'Tue Dec 22 09:00:00 2026', args: 'C:\\Windows\\explorer.exe' },
      0: { ppid: 0, start: 'Tue Dec 22 08:00:00 2026', args: 'System Idle Process' },
    };
    expect(lib.hostProcess(500, (pid: number) => chain[pid] ?? null)).toBeNull();
  });

  it('isClaudeHost names claude.exe and node or bun running claude-code/cli.js from a Windows path, quoted or not', async () => {
    const lib = await loadLib();
    expect(lib.isClaudeHost('C:\\Users\\u\\.local\\bin\\claude.exe --resume abc')).toBe(true);
    expect(lib.isClaudeHost('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" --resume abc')).toBe(true);
    expect(lib.isClaudeHost('C:\\Windows\\System32\\cmd.exe /d /s /c "claude.exe --resume abc"')).toBe(false);
    expect(lib.isClaudeHost('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\mcp.js"')).toBe(false);
  });

  it('windowsProcessInfo gives null for a pid that is not in the table, read through PowerShell itself', async () => {
    const lib = await loadLib();
    expect(lib.windowsProcessInfo(2147483000)).toBeNull();
  }, PS_TEST_TIMEOUT_MS);

  it('hostAlive on Windows: a claude host at the recorded pid that started at another time is gone, the same start is alive', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    expect(lib.hostAlive(record, () => ({ ppid: 0, start: 'Tue Dec 22 11:00:00 2026', args: 'C:\\Program Files\\Claude\\claude.exe' }))).toBe(false);
    expect(lib.hostAlive(record, () => ({ ppid: 0, start: 'Tue Dec 22 09:00:02 2026', args: 'C:\\Users\\u\\.local\\bin\\claude.exe' }))).toBe(true);
  });

  it('a host read that fails is recorded as unreadable, and the host of the earlier record is cleared', async () => {
    const lib = await loadLib();
    const globalRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-global-'));
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-omc-'));
    roots.push(globalRoot, omcRoot);
    mkdirSync(join(omcRoot, 'state', 'sessions', 's1'), { recursive: true });
    writeFileSync(join(omcRoot, 'state', 'sessions', 's1', 'recover.json'), JSON.stringify({ hostPid: 2147483646, hostStart: 'Tue Dec 22 09:00:00 2026', hostUnreadable: false }));
    lib.recordSessionForRecovery({
      omcRoot,
      directory: omcRoot,
      data: {},
      sessionId: 's1',
      env: { OMC_RECOVER: '1', OMC_STATE_DIR: globalRoot },
      lookup: () => {
        throw new Error('PowerShell is blocked');
      },
    });
    const record = JSON.parse(readFileSync(join(omcRoot, 'state', 'sessions', 's1', 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ hostPid: null, hostStart: null, hostUnreadable: true });
  });

  it('without a lookup the hook writes the record unread at once, clearing the earlier host, and does not wait for PowerShell', async () => {
    const lib = await loadLib();
    const globalRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-global-'));
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-omc-'));
    roots.push(globalRoot, omcRoot);
    const dir = join(omcRoot, 'state', 'sessions', 's2');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'recover.json'), JSON.stringify({ hostPid: 2147483646, hostStart: 'Tue Dec 22 09:00:00 2026', hostUnreadable: false }));
    const started = Date.now();
    lib.recordSessionForRecovery({ omcRoot, directory: omcRoot, data: {}, sessionId: 's2', env: { OMC_RECOVER: '1', OMC_STATE_DIR: globalRoot, OMC_HOOK_RUNNER_PARENT_PID: String(process.pid) } });
    expect(Date.now() - started).toBeLessThan(1000);
    const record = JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ hostPid: null, hostStart: null, hostUnreadable: true });
    expect(typeof record.startToken).toBe('string');
  }, PS_TEST_TIMEOUT_MS);

  it('the host reader writes only the record of its own start, and records the claude host of a readable table', async () => {
    const lib = await loadLib();
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-token-'));
    roots.push(omcRoot);
    const dir = join(omcRoot, 'state', 'sessions', 's3');
    mkdirSync(dir, { recursive: true });
    const unread = { startToken: 'start-b', hostPid: null, hostStart: null, hostUnreadable: true, machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    writeFileSync(join(dir, 'recover.json'), JSON.stringify(unread));
    // The chain is the fake claude's own: it is the first link, so the answer does not depend on how deep the runner sits.
    const claude = fakeClaude(omcRoot);
    try {
      await started(claude);
      lib.readHostIntoRecord({ omcRoot, sid: 's3', startToken: 'start-a', hookPid: process.pid, runnerParent: claude.pid, writtenAt: Date.now() });
      expect(JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8'))).toEqual(unread);
      lib.readHostIntoRecord({ omcRoot, sid: 's3', startToken: 'start-b', hookPid: process.pid, runnerParent: claude.pid, writtenAt: Date.now() });
      expect(JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8'))).toMatchObject({ startToken: 'start-b', hostPid: claude.pid, hostUnreadable: false });
    } finally {
      claude.kill();
    }
  }, PS_TEST_TIMEOUT_MS);

  it('a dead runner parent and a dead hook leave the record unreadable: a broken chain never writes a host', async () => {
    const lib = await loadLib();
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-dead-'));
    roots.push(omcRoot);
    const dir = join(omcRoot, 'state', 'sessions', 's5');
    mkdirSync(dir, { recursive: true });
    const unread = { startToken: 'start-dead', hostPid: null, hostStart: null, hostUnreadable: true, machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    writeFileSync(join(dir, 'recover.json'), JSON.stringify(unread));
    lib.readHostIntoRecord({ omcRoot, sid: 's5', startToken: 'start-dead', hookPid: 2147483001, runnerParent: 2147483000, writtenAt: Date.now() });
    expect(JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8'))).toEqual(unread);
  }, PS_TEST_TIMEOUT_MS);

  it('a runner parent that started after the record was written is a reused pid: the record stays unreadable', async () => {
    const lib = await loadLib();
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-reused-'));
    roots.push(omcRoot);
    const dir = join(omcRoot, 'state', 'sessions', 's6');
    mkdirSync(dir, { recursive: true });
    const unread = { startToken: 'start-reused', hostPid: null, hostStart: null, hostUnreadable: true, machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    writeFileSync(join(dir, 'recover.json'), JSON.stringify(unread));
    // The record is dated 1970: this runner (started later) cannot be the process the hook saw.
    lib.readHostIntoRecord({ omcRoot, sid: 's6', startToken: 'start-reused', hookPid: process.pid, runnerParent: process.pid, writtenAt: 1000 });
    expect(JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8'))).toEqual(unread);
  }, PS_TEST_TIMEOUT_MS);

  it('the host reader reads a process table bigger than 1 MB: the record is written, not left unreadable by a full buffer', async () => {
    const lib = await loadLib();
    // Forty processes with 30000-character command lines make a table of about 1.2 MB, more than execFileSync's default 1 MB buffer.
    const children = Array.from({ length: 40 }, () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'x'.repeat(30_000)], { stdio: 'ignore', windowsHide: true }));
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-win-big-'));
    roots.push(omcRoot);
    const dir = join(omcRoot, 'state', 'sessions', 's7');
    mkdirSync(dir, { recursive: true });
    // The claude host is the runner's parent and carries the long command line too: its chain is its own, whatever the runner depth.
    const claude = fakeClaude(omcRoot, ['x'.repeat(30_000)]);
    try {
      await Promise.all([...children, claude].map(started));
      writeFileSync(join(dir, 'recover.json'), JSON.stringify({ startToken: 'start-big', hostPid: null, hostStart: null, hostUnreadable: true }));
      lib.readHostIntoRecord({ omcRoot, sid: 's7', startToken: 'start-big', hookPid: process.pid, runnerParent: claude.pid, writtenAt: Date.now() });
      expect(JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8'))).toMatchObject({ startToken: 'start-big', hostPid: claude.pid, hostUnreadable: false });
    } finally {
      claude.kill();
      for (const child of children) child.kill();
    }
  }, PS_TEST_TIMEOUT_MS);

  it('SessionStart through run.cjs records its claude host within the hook budget', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-hook-budget-'));
    roots.push(base);
    const stateDir = join(base, 'omc');
    const project = join(base, 'project');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
    // The fake claude host: a node process whose command line names claude-code/cli.js, as the real host does. It starts the hook
    // the way Claude Code does (node run.cjs <hook>, the event on stdin). Its output goes to a file, so the test does not wait on
    // pipes that the hook's background children could hold.
    const cli = join(base, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    mkdirSync(dirname(cli), { recursive: true });
    const hookOut = join(base, 'hook.out');
    const hostResult = join(base, 'host.json');
    const event = JSON.stringify({ session_id: 'budget1', cwd: project, source: 'startup' });
    writeFileSync(cli, [
      "const { spawnSync } = require('node:child_process');",
      "const { openSync, writeFileSync } = require('node:fs');",
      'const started = Date.now();',
      `const r = spawnSync(process.execPath, [${JSON.stringify(join(REPO, 'scripts', 'run.cjs'))}, ${JSON.stringify(join(REPO, 'scripts', 'session-start.mjs'))}], { input: ${JSON.stringify(event)}, stdio: ['pipe', openSync(${JSON.stringify(hookOut)}, 'w'), 'ignore'], env: process.env, windowsHide: true, timeout: 30000 });`,
      `writeFileSync(${JSON.stringify(hostResult)}, JSON.stringify({ ms: Date.now() - started, status: r.status }));`,
      // Stays alive: the detached host reader reads the process table after the hook has returned, and this process must still be there.
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const host = spawn(process.execPath, [cli], {
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO, OMC_RECOVER: '1', OMC_STATE_DIR: stateDir },
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      await waitFor(() => (existsSync(hostResult) ? true : undefined), 40_000);
      const { ms, status } = JSON.parse(readFileSync(hostResult, 'utf-8'));
      expect(status).toBe(0);
      // hooks.json gives SessionStart 5 s. The runner kills a hook that overruns its inner budget before it prints anything, so the
      // answer on stdout is the proof that the hook finished in time.
      expect(ms).toBeLessThan(5000);
      expect(readFileSync(hookOut, 'utf-8')).toContain('"continue":true');
      // The detached reader writes the record of this start: the host is the fake claude process, the parent the runner received.
      // The state root is the one the hook computed under OMC_STATE_DIR: the recover index it wrote names it.
      let record: Record<string, unknown> | undefined;
      try {
        record = await waitFor(() => {
          const parsed = recordUnder(stateDir, 'budget1');
          return parsed?.hostUnreadable === false ? parsed : undefined;
        }, 20_000);
      } catch (error) {
        throw new Error(`${(error as Error).message}\n${stateDump(stateDir, 'budget1')}`);
      }
      expect(record, stateDump(stateDir, 'budget1')).toMatchObject({ hostPid: host.pid, hostUnreadable: false });
    } finally {
      host.kill();
    }
  }, 90_000);
});
