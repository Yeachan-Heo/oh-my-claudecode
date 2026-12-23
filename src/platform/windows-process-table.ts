/**
 * The process table of a native Windows host, read through Win32_Process.
 *
 * `ps` does not exist on Windows. The two callers that need the parent of each process read the table here, with one
 * powershell.exe call: the pane process tree of a team shutdown (OMC_TEAM_KILL_PANE_TREE, src/team/tmux-session.ts) and
 * the program that holds a worker pane for the panel quota wait (OMC_PANEL_QUOTA_WAIT, src/features/rate-limit-wait).
 * Each row carries the parent PID and the start time of the process in .NET ticks, the same StartTime that
 * `currentStrictProcessStartIdentity` (src/team/team-owner-epoch.ts) reads, so a start time from this table names the
 * same process as `win32:<ticks>` does elsewhere.
 */

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

export interface WindowsProcessEntry {
  ppid: number;
  /** Start time of the process in .NET ticks (UTC), or null when Windows did not report it. */
  startTicks: string | null;
}

export type WindowsProcessTable = Map<number, WindowsProcessEntry>;

export interface WindowsChild {
  pid: number;
  startTicks: string | null;
}

export const WINDOWS_PROCESS_TABLE_TIMEOUT_MS = 5000;

// One line per process: "<pid> <parent pid> <start ticks>", the ticks empty when the process cannot be opened.
const PROCESS_TABLE_SCRIPT = "Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { $t = ''; try { $t = [string][System.Diagnostics.Process]::GetProcessById([int]$_.ProcessId).StartTime.ToUniversalTime().Ticks } catch {}; '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $t }";

const PROCESS_TABLE_ARGS = ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TABLE_SCRIPT];

type RunOptions = { encoding: 'utf8'; timeout: number; windowsHide: boolean };
export type AsyncRun = (file: string, args: string[], options: RunOptions) => Promise<{ stdout: string }>;
export type SyncRun = (file: string, args: string[], options: RunOptions) => string;

// Looked up at call time: a test that mocks node:child_process without execFile still loads this module.
const execFileAsync: AsyncRun = (file, args, options) =>
  promisify(execFile)(file, args, options) as unknown as Promise<{ stdout: string }>;
const runOptions = (): RunOptions => ({ encoding: 'utf8', timeout: WINDOWS_PROCESS_TABLE_TIMEOUT_MS, windowsHide: true });

/**
 * Parses the output of the process table script. Null when a line does not have the expected form, a PID is not a
 * positive integer, or no process is listed, so a caller never acts on a partial or garbled table.
 */
export function parseWindowsProcessTable(stdout: string): WindowsProcessTable | null {
  const table: WindowsProcessTable = new Map();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const match = /^(\d+) (\d+)(?: (\d+))?$/.exec(line);
    if (!match) return null;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    table.set(pid, { ppid: Number(match[2]), startTicks: match[3] ?? null });
  }
  return table.size > 0 ? table : null;
}

/** Reads the process table now. Null when the call fails, times out or its output does not parse. */
export async function readWindowsProcessTable(run: AsyncRun = execFileAsync): Promise<WindowsProcessTable | null> {
  try {
    const { stdout } = await run('powershell', PROCESS_TABLE_ARGS, runOptions());
    return parseWindowsProcessTable(stdout);
  } catch {
    return null;
  }
}

/** Synchronous variant of `readWindowsProcessTable`, for the pane adapter that reads with `execFileSync`. */
export function readWindowsProcessTableSync(run: SyncRun = execFileSync as unknown as SyncRun): WindowsProcessTable | null {
  try {
    return parseWindowsProcessTable(run('powershell', PROCESS_TABLE_ARGS, runOptions()));
  } catch {
    return null;
  }
}

/** The parent link of every process in the table, in the shape the pane process tree reads. */
export async function readWindowsProcessRecords(run?: AsyncRun): Promise<Map<number, { ppid: number }>> {
  const records = new Map<number, { ppid: number }>();
  const table = await readWindowsProcessTable(run);
  if (table) for (const [pid, entry] of table) records.set(pid, { ppid: entry.ppid });
  return records;
}

/** The direct children of a process in a table, ordered by PID. The process itself is never its own child. */
export function windowsChildrenOf(table: WindowsProcessTable, parentPid: number): WindowsChild[] {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return [];
  const children: WindowsChild[] = [];
  for (const [pid, entry] of table) {
    if (entry.ppid === parentPid && pid !== parentPid) children.push({ pid, startTicks: entry.startTicks });
  }
  return children.sort((a, b) => a.pid - b.pid);
}

/** Direct children of a process read now, or null when the table cannot be read. */
export function readWindowsChildrenSync(parentPid: number, run?: SyncRun): WindowsChild[] | null {
  const table = readWindowsProcessTableSync(run);
  return table === null ? null : windowsChildrenOf(table, parentPid);
}
