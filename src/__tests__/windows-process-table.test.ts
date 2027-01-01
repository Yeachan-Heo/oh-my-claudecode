import { describe, expect, it, vi } from 'vitest';
import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import {
  WINDOWS_PROCESS_TABLE_MAX_BUFFER_BYTES,
  WINDOWS_PROCESS_TABLE_TIMEOUT_MS,
  parseWindowsProcessTable,
  readWindowsChildrenSync,
  readWindowsProcessRecords,
  readWindowsProcessTable,
  readWindowsProcessTableSync,
  windowsChildrenOf,
} from '../platform/windows-process-table.js';
import { currentStrictProcessStartIdentity } from '../team/team-owner-epoch.js';
import { terminateServiceOwnerProcessGroup, windowsOwnerTreeTerminationScript } from '../team/runtime-owner-process-tree.js';

// A row is "<pid>|<parent pid>|<start ticks>|<creation ticks>|<name>|<command line>". The creation ticks equal the start ticks
// unless a case says otherwise: the process was read as the one it is.
function row(pid: number, ppid: number, startTicks: string, name: string, commandLine: string, creationTicks = startTicks): string {
  return [pid, ppid, startTicks, creationTicks, name, commandLine].join('|');
}

// Row 0 is the System Idle Process, which Windows always lists. Pid 4242 is the pane root; 4243 its child with a start time;
// 4300 a child whose start time was not reported; 5000 an unrelated process whose parent is not listed.
const TABLE_TEXT = [
  row(0, 0, '', '', ''),
  row(4, 0, '', 'System', ''),
  row(4242, 100, '1795000000123', 'pwsh.exe', 'pwsh'),
  row(4243, 4242, '1795000000456', 'claude.exe', 'claude --resume'),
  row(4300, 4242, '', 'node.exe', 'node --inspect'),
  row(5000, 1, '1795000000999', 'explorer.exe', 'explorer'),
  '',
].join('\n');

// The same table after 4243 exited.
const TABLE_AFTER_CHILD_EXITED = [
  row(4242, 100, '1795000000123', 'pwsh.exe', 'pwsh'),
  row(5000, 1, '1795000000999', 'explorer.exe', 'explorer'),
  '',
].join('\n');

// Pid 4242 is the root, started at 1000. 5000 is an orphan: its parent exited, and a process that started at 1000 took the
// PID 4242. 5001 started after 5000, under it. 4243 is a child of the root; 4244 is listed under 4243 but started before it;
// 4245 is a valid child of 4243.
const ORPHAN_TABLE_TEXT = [
  row(4242, 100, '1000', 'pwsh.exe', 'pwsh'),
  row(5000, 4242, '500', 'node.exe', 'node'),
  row(5001, 5000, '600', 'node.exe', 'node'),
  row(4243, 4242, '2000', 'node.exe', 'node'),
  row(4244, 4243, '1500', 'node.exe', 'node'),
  row(4245, 4243, '3000', 'node.exe', 'node'),
  '',
].join('\n');

describe('parseWindowsProcessTable', () => {
  it('reads the parent PID, the start ticks, the name and the command line of each row, and no ticks when the row has none', () => {
    const table = parseWindowsProcessTable(TABLE_TEXT);
    expect(table?.get(4243)).toEqual({ ppid: 4242, startTicks: '1795000000456', name: 'claude.exe', commandLine: 'claude --resume' });
    expect(table?.get(4300)).toEqual({ ppid: 4242, startTicks: null, name: 'node.exe', commandLine: 'node --inspect' });
    expect(table?.get(4)).toEqual({ ppid: 0, startTicks: null, name: 'System', commandLine: '' });
  });

  it('keeps pipes that the command line itself holds, since the name is the field before it', () => {
    const table = parseWindowsProcessTable(row(4400, 4242, '1795000000777', 'cmd.exe', 'cmd /c echo a|b') + '\n');
    expect(table?.get(4400)).toEqual({ ppid: 4242, startTicks: '1795000000777', name: 'cmd.exe', commandLine: 'cmd /c echo a|b' });
  });

  it('skips the row of PID 0, the System Idle Process, whatever its parent, and keeps the rest of the table', () => {
    expect([...parseWindowsProcessTable(row(0, 0, '', '', '') + '\n' + row(0, 4, '', '', '') + '\n' + row(4242, 100, '7', 'pwsh.exe', 'pwsh') + '\n')!.keys()]).toEqual([4242]);
    expect(parseWindowsProcessTable(TABLE_TEXT)?.has(0)).toBe(false);
  });

  it('ignores blank lines and CRLF line endings', () => {
    const table = parseWindowsProcessTable('\r\n' + row(4242, 100, '7', 'pwsh.exe', 'pwsh') + '\r\n\r\n' + row(4243, 4242, '8', 'node.exe', 'node') + '\r\n');
    expect([...table!.keys()]).toEqual([4242, 4243]);
  });

  it('returns null, never a partial table, for a garbled line, a start time that is not digits, or when no process is listed', () => {
    expect(parseWindowsProcessTable('4242|100|7|7|pwsh.exe|pwsh\nnot a row\n')).toBeNull();
    expect(parseWindowsProcessTable('4242 100 7 pwsh.exe pwsh\n')).toBeNull();
    expect(parseWindowsProcessTable('4242|100|7|pwsh.exe\n')).toBeNull();
    expect(parseWindowsProcessTable('4242|100|7|pwsh.exe|pwsh\n')).toBeNull();
    expect(parseWindowsProcessTable('4242|100|x|x|pwsh.exe|pwsh\n')).toBeNull();
    expect(parseWindowsProcessTable('')).toBeNull();
    expect(parseWindowsProcessTable('\n\n')).toBeNull();
    expect(parseWindowsProcessTable(row(0, 0, '', '', '') + '\n')).toBeNull();
  });

  it('takes the start ticks of a row as unknown when its creation ticks are missing', () => {
    const table = parseWindowsProcessTable(row(4500, 4242, '1795000000500', 'node.exe', 'node', '') + '\n');
    expect(table?.get(4500)?.startTicks).toBeNull();
  });

  it('takes the start ticks of a row as unknown when they differ from its creation ticks, as when the PID was reused in between', () => {
    // The creation ticks are 100 s before the start ticks: the start time belongs to another process than the one the row names.
    const table = parseWindowsProcessTable(row(4500, 4242, '1795000000500', 'node.exe', 'node', '1794000000000') + '\n');
    expect(table?.get(4500)).toEqual({ ppid: 4242, startTicks: null, name: 'node.exe', commandLine: 'node' });
  });

  it('keeps the start ticks when they differ from the creation ticks only by rounding of the two readings', () => {
    const table = parseWindowsProcessTable(row(4500, 4242, '1795000000456', 'node.exe', 'node', '1795000000450') + '\n');
    expect(table?.get(4500)?.startTicks).toBe('1795000000456');
  });
});

describe('readWindowsProcessTable', () => {
  it('reads the table with one powershell call that lists Win32_Process, bounded by the timeout', async () => {
    const run = vi.fn(async (_file: string, _args: string[], _options: { timeout: number }) => ({ stdout: TABLE_TEXT }));
    const table = await readWindowsProcessTable(run);
    expect(table?.get(4243)?.ppid).toBe(4242);
    expect(run).toHaveBeenCalledTimes(1);
    const [file, args, options] = run.mock.calls[0] as unknown as [string, string[], { timeout: number; maxBuffer: number }];
    expect(file).toBe('powershell');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(args[3]).toContain('Get-CimInstance Win32_Process');
    expect(args[3]).toContain('$_.CommandLine');
    expect(args[3]).toContain('$_.CreationDate');
    expect(options.timeout).toBe(WINDOWS_PROCESS_TABLE_TIMEOUT_MS);
    expect(WINDOWS_PROCESS_TABLE_TIMEOUT_MS).toBe(5000);
    expect(options.maxBuffer).toBe(WINDOWS_PROCESS_TABLE_MAX_BUFFER_BYTES);
    expect(WINDOWS_PROCESS_TABLE_MAX_BUFFER_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
  });

  it('returns null when the call cannot start', async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' }); });
    expect(await readWindowsProcessTable(run)).toBeNull();
  });

  it('returns null when the call times out or is killed', async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null }); });
    expect(await readWindowsProcessTable(run)).toBeNull();
  });

  it('reads the table again on every call, so a later read shows what exited since the earlier one', async () => {
    const outputs = [TABLE_TEXT, TABLE_AFTER_CHILD_EXITED];
    const run = vi.fn(async () => ({ stdout: outputs.shift()! }));
    expect((await readWindowsProcessTable(run))?.has(4243)).toBe(true);
    expect((await readWindowsProcessTable(run))?.has(4243)).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('reads a table past execFile\'s default 1 MiB buffer, as both the async and the sync call', async () => {
    // Each row carries its full command line (up to 32 767 characters on Windows). This table is about 1.3 MB; the fake call
    // fails the way execFile does when the output is larger than the buffer it was given.
    const longLine = 'x'.repeat(32_000);
    const rows = Array.from({ length: 40 }, (_, index) => row(5000 + index, 4242, '1795000000456', 'chrome.exe', longLine));
    const big = [row(4242, 100, '1795000000123', 'pwsh.exe', 'pwsh'), ...rows, ''].join('\n');
    expect(Buffer.byteLength(big)).toBeGreaterThan(1024 * 1024);
    const run = vi.fn(async (_file: string, _args: string[], options: { maxBuffer: number }) => {
      if (Buffer.byteLength(big) > options.maxBuffer) {
        throw Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      }
      return { stdout: big };
    });
    const table = await readWindowsProcessTable(run);
    expect(table?.size).toBe(41);
    expect(table?.get(5039)?.commandLine).toHaveLength(32_000);
    const sync = readWindowsProcessTableSync(vi.fn((_file: string, _args: string[], options: { maxBuffer: number }) => {
      if (Buffer.byteLength(big) > options.maxBuffer) throw new Error('stdout maxBuffer length exceeded');
      return big;
    }));
    expect(sync?.size).toBe(41);
  });

  it('returns null when the output does not parse', async () => {
    expect(await readWindowsProcessTable(vi.fn(async () => ({ stdout: 'Access denied\n' })))).toBeNull();
  });
});

describe('readWindowsProcessRecords', () => {
  it('gives the parent link of each process whose link is trusted, and none for a row without a start time or an unlisted parent', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => ({ stdout: TABLE_TEXT })));
    expect(records.get(4243)).toEqual({ ppid: 4242 });
    expect(records.has(4300)).toBe(false);
    expect(records.has(5000)).toBe(false);
    expect(records.has(0)).toBe(false);
  });

  it('drops the link of a child that started before its parent, at every level of the tree', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => ({ stdout: ORPHAN_TABLE_TEXT })));
    expect(records.has(5000)).toBe(false);
    // Its own link holds (5001 started after the PID 5000 it names); the tree is cut at 5000, which has no record.
    expect(records.get(5001)).toEqual({ ppid: 5000 });
    expect(records.has(4244)).toBe(false);
    expect(records.get(4243)).toEqual({ ppid: 4242 });
    expect(records.get(4245)).toEqual({ ppid: 4243 });
  });

  it('is empty, so nothing is found and nothing is signalled, when the table cannot be read', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => { throw new Error('timed out'); }));
    expect(records.size).toBe(0);
  });
});

describe('windowsChildrenOf', () => {
  it('lists the direct children of a process with their start ticks, name and command line, and leaves out a child whose start time is unknown', () => {
    const table = parseWindowsProcessTable(TABLE_TEXT)!;
    expect(windowsChildrenOf(table, 4242)).toEqual([
      { pid: 4243, startTicks: '1795000000456', name: 'claude.exe', commandLine: 'claude --resume' },
    ]);
  });

  it('leaves out a child whose start time does not agree with its creation time', () => {
    const table = parseWindowsProcessTable([
      row(4242, 100, '1000', 'pwsh.exe', 'pwsh'),
      row(4243, 4242, '1795100000000', 'node.exe', 'node', '1795000000000'),
      '',
    ].join('\n'))!;
    expect(windowsChildrenOf(table, 4242)).toEqual([]);
  });

  it('orders the children by PID', () => {
    const table = parseWindowsProcessTable([
      row(4242, 100, '1000', 'pwsh.exe', 'pwsh'),
      row(4250, 4242, '2000', 'node.exe', 'node'),
      row(4243, 4242, '1500', 'node.exe', 'node'),
      '',
    ].join('\n'))!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.pid)).toEqual([4243, 4250]);
  });

  it('never counts a process as its own child, and finds nothing for a parent that is not a usable PID', () => {
    const table = parseWindowsProcessTable([
      row(4242, 4242, '1', 'pwsh.exe', 'pwsh'),
      row(4243, 4242, '2', 'node.exe', 'node'),
      '',
    ].join('\n'))!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.pid)).toEqual([4243]);
    expect(windowsChildrenOf(table, 0)).toEqual([]);
    expect(windowsChildrenOf(table, Number.NaN)).toEqual([]);
  });

  it('compares start times as numbers, not as text: a child with more digits is newer', () => {
    const table = parseWindowsProcessTable([
      row(4242, 100, '999', 'pwsh.exe', 'pwsh'),
      row(4243, 4242, '10000', 'node.exe', 'node'),
      '',
    ].join('\n'))!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.startTicks)).toEqual(['10000']);
  });

  it('drops an orphan older than its parent, and a child that started before its parent at a lower level', () => {
    const table = parseWindowsProcessTable(ORPHAN_TABLE_TEXT)!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.pid)).toEqual([4243]);
    expect(windowsChildrenOf(table, 4243).map((child) => child.pid)).toEqual([4245]);
  });
});

describe('readWindowsChildrenSync', () => {
  it('lists the trusted children of a listed parent, and is null when the table is unreadable', () => {
    // No row names 4242 as parent without a start time: that is the null case below, not a list.
    const trusted = [
      row(4242, 100, '1795000000123', 'pwsh.exe', 'pwsh'),
      row(4243, 4242, '1795000000456', 'claude.exe', 'claude --resume'),
      row(5000, 1, '1795000000999', 'explorer.exe', 'explorer'),
      '',
    ].join('\n');
    expect(readWindowsChildrenSync(4242, vi.fn(() => trusted))).toMatchObject([{ pid: 4243, startTicks: '1795000000456' }]);
    expect(readWindowsChildrenSync(4242, vi.fn(() => { throw new Error('boom'); }))).toBeNull();
  });

  it('is null when the parent is not listed, or is listed without a start time', () => {
    expect(readWindowsChildrenSync(4242, vi.fn(() => row(4243, 4242, '1795000000456', 'node.exe', 'node') + '\n'))).toBeNull();
    expect(readWindowsChildrenSync(4242, vi.fn(() => [
      row(4242, 100, '', 'pwsh.exe', 'pwsh'),
      row(4243, 4242, '1795000000456', 'node.exe', 'node'),
      '',
    ].join('\n')))).toBeNull();
  });

  it('is null when a row names the parent and has no start time: that row may be a child that cannot be told apart', () => {
    expect(readWindowsChildrenSync(4242, vi.fn(() => [
      row(4242, 100, '7', 'pwsh.exe', 'pwsh'),
      row(4243, 4242, '8', 'node.exe', 'node'),
      row(4300, 4242, '', 'node.exe', 'node'),
      '',
    ].join('\n')))).toBeNull();
  });

  it('is the empty list for a listed parent with no child', () => {
    expect(readWindowsChildrenSync(4242, vi.fn(() => [
      row(4242, 100, '7', 'pwsh.exe', 'pwsh'),
      row(5000, 1, '9', 'explorer.exe', 'explorer'),
      '',
    ].join('\n')))).toEqual([]);
  });
});

describe('readWindowsProcessTableSync', () => {
  it('parses the output of the synchronous call, and is null when the call throws', () => {
    expect(readWindowsProcessTableSync(vi.fn(() => TABLE_TEXT))?.get(4243)?.startTicks).toBe('1795000000456');
    expect(readWindowsProcessTableSync(vi.fn(() => { throw new Error('boom'); }))).toBeNull();
  });
});

describe.runIf(process.platform === 'win32')('the real Win32_Process table on native Windows', () => {
  it('lists this process and its child, and the start identity of this process is the one team-owner-epoch reads', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const table = await readWindowsProcessTable();
      expect(table, 'the real call must parse').not.toBeNull();
      // A start time is kept only when it agrees with the creation time of the same process, so this also checks that they agree.
      const self = table!.get(process.pid);
      expect(self?.startTicks, 'this process has a start time that agrees with its creation time').toMatch(/^\d+$/);
      expect(self?.name, 'this process has an executable name').toBeTruthy();
      expect(self?.commandLine, 'this process has a command line').toBeTruthy();
      expect(`win32:${self!.startTicks}`).toBe(currentStrictProcessStartIdentity(process.pid));
      expect(child.pid).toBeTypeOf('number');
      expect(table!.get(child.pid!)?.ppid).toBe(process.pid);
      expect(windowsChildrenOf(table!, process.pid).map((entry) => entry.pid)).toContain(child.pid);

      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill();
      await exited;
      const after = await readWindowsProcessTable();
      expect(after?.has(child.pid!), 'a fresh read no longer lists the exited child').toBe(false);
    } finally {
      child.kill();
    }
  });
});

describe.runIf(process.platform === 'win32')('team owner tree termination on real Windows', () => {
  const powershell = (script: string, timeout: number) => new Promise<number>((resolveExit) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout },
      (error) => resolveExit(error ? Number(error.code ?? -1) : 0));
  });
  const startTicks = (pid: number) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`], { encoding: 'utf8', windowsHide: true }).trim();

  /** A process that prints a line every 100 ms, with the times at which the lines arrived. */
  async function startTicker(): Promise<{ child: ChildProcess; pid: number; ticks: number[] }> {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => console.log(1), 100)'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const ticks: number[] = [];
    child.stdout!.on('data', () => { ticks.push(Date.now()); });
    await vi.waitFor(() => expect(ticks.length).toBeGreaterThan(0), { timeout: 10_000 });
    return { child, pid: child.pid!, ticks };
  }

  it('resumes a suspended process at the deadline while the process query hangs', async () => {
    const { child, pid, ticks } = await startTicker();
    try {
      const script = windowsOwnerTreeTerminationScript([{ pid, startTicks: startTicks(pid) }], Date.now() + 20_000);
      expect(await powershell(`function Get-CimInstance { Start-Sleep -Seconds 120 }\n${script}`, 60_000)).toBe(5);
      const ended = Date.now();
      await vi.waitFor(() => expect(ticks.at(-1)!).toBeGreaterThan(ended + 500), { timeout: 10_000 });
      // The process really was suspended in between.
      expect(Math.max(...ticks.slice(1).map((at, index) => at - ticks[index]!))).toBeGreaterThan(2_000);
    } finally {
      child.kill('SIGKILL');
    }
  }, 90_000);

  it('kills nothing when the PID of a listed child belongs to another process by now', async () => {
    const owner = await startTicker();
    const other = await startTicker();
    try {
      // The row describes an earlier child of the owner; `other` has its PID now.
      const query = `function Get-CimInstance { [pscustomobject]@{ ProcessId = ${other.pid}; ParentProcessId = ${owner.pid}; CreationDate = [System.Diagnostics.Process]::GetProcessById(${other.pid}).StartTime.AddMilliseconds(-50) } }`;
      const script = windowsOwnerTreeTerminationScript([{ pid: owner.pid, startTicks: startTicks(owner.pid) }], Date.now() + 40_000);
      expect(await powershell(`${query}\n${script}`, 60_000)).toBe(3);
      const ended = Date.now();
      for (const { ticks } of [owner, other]) {
        await vi.waitFor(() => expect(ticks.at(-1)!).toBeGreaterThan(ended + 500), { timeout: 10_000 });
      }
    } finally {
      owner.child.kill('SIGKILL');
      other.child.kill('SIGKILL');
    }
  }, 90_000);

  it('finds and kills a child that only the process query lists', async () => {
    const child = spawn(process.execPath, ['-e',
      "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }); console.log(c.pid); setInterval(() => {}, 1000);",
    ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let output = '';
    child.stdout!.on('data', (chunk) => { output += String(chunk); });
    let grandchildPid: number | undefined;
    try {
      await vi.waitFor(() => expect(output).toMatch(/^\d+\s/), { timeout: 10_000 });
      const listed = grandchildPid = Number(output.trim());
      const script = windowsOwnerTreeTerminationScript([{ pid: child.pid!, startTicks: startTicks(child.pid!) }], Date.now() + 40_000);
      expect(await powershell(script, 60_000)).toBe(0);
      await vi.waitFor(() => expect(() => process.kill(listed, 0)).toThrow(), { timeout: 10_000 });
      await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 10_000 });
    } finally {
      child.kill('SIGKILL');
      if (grandchildPid !== undefined) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  }, 90_000);

  it('terminates the owner tree', async () => {
    const { child, pid } = await startTicker();
    try {
      const identity = `win32:${startTicks(pid)}`;
      expect(await terminateServiceOwnerProcessGroup(pid, identity, identity, 45_000)).toBe('terminated');
      await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 10_000 });
    } finally {
      child.kill('SIGKILL');
    }
  }, 90_000);
});
