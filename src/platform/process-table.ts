/**
 * The process table of a POSIX host, read with one `ps` call: the PID, parent, resident size, CPU time, age and command of
 * each process. Native Windows has no `ps`, so the table reads as unknown there (null); see windows-process-table.ts for the
 * Win32_Process table that the Windows callers use instead.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readStat } from './proc-stat.js';

export interface ProcessRow {
  pid: number;
  ppid: number;
  rssKb: number;
  /** Total CPU time of the process in seconds, or null when it cannot be read. */
  cpuSeconds: number | null;
  /**
   * CPU time of the children the process has already waited for, in seconds. A child that started and ended inside a sampling
   * window is seen only here, once its parent reaps it. Null where the host reports no such time; see cpuTimesOf.
   */
  childCpuSeconds: number | null;
  ageSeconds: number;
  /** Command name as ps prints it; may contain spaces. */
  command: string;
}

export interface PsRunOptions {
  encoding: 'utf8';
  timeout: number;
  maxBuffer: number;
  env: NodeJS.ProcessEnv;
}

export type PsRun = (file: string, args: string[], options: PsRunOptions) => Promise<{ stdout: string }>;

export interface ProcessTableDeps {
  run?: PsRun;
  /** Defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Root of the proc filesystem read for CPU time on Linux. Defaults to /proc. */
  procRoot?: string;
}

export const PROCESS_TABLE_TIMEOUT_MS = 2000;
export const PROCESS_TABLE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

// USER_HZ: clock ticks per second in /proc.
const USER_HZ = 100;

const PS_ARGS = ['-axo', 'pid=,ppid=,rss=,time=,etime=,comm='];

// One line per process; the command is the rest of the line, so it may hold spaces. Blank fields before the numbers are
// removed by the trim in parsePsTable. The command may be empty.
const PS_ROW = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/;

// [[dd-]hh:]mm:ss[.cc], the shape of ps time and etime. Days only appear with hours.
const PS_DURATION = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/;

const defaultRun: PsRun = (file, args, options) =>
  promisify(execFile)(file, args, options) as unknown as Promise<{ stdout: string }>;

/** Seconds for a ps duration, or null when the text is not in that shape. */
export function parsePsDuration(text: string): number | null {
  const match = PS_DURATION.exec(text.trim());
  if (!match) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/**
 * Parses the ps output. Null when a line does not have the expected form or the table has no process, so a caller never
 * acts on a partial table. A time field in an unexpected format leaves that row's cpuSeconds null; the row is kept.
 */
function parsePsTable(stdout: string, platform: NodeJS.Platform, procRoot: string): Map<number, ProcessRow> | null {
  const table = new Map<number, ProcessRow>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const match = PS_ROW.exec(line);
    if (!match) return null;
    const pid = Number(match[1]);
    const ageSeconds = parsePsDuration(match[5]);
    if (!Number.isSafeInteger(pid) || ageSeconds === null) return null;
    table.set(pid, {
      pid,
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      ...cpuTimesOf(platform, procRoot, pid, match[4]),
      ageSeconds,
      command: match[6] ?? '',
    });
  }
  return table.size > 0 ? table : null;
}

/**
 * CPU seconds of the process and of the children it has already waited for. Linux reads the exact ticks from /proc. Other hosts
 * use the ps time field for the process only: ps on macOS has no field for reaped children, and Windows has no ps table at all,
 * so childCpuSeconds is null there and callers count reaped children as 0. Each value is null when it cannot be read.
 */
function cpuTimesOf(
  platform: NodeJS.Platform,
  procRoot: string,
  pid: number,
  time: string,
): { cpuSeconds: number | null; childCpuSeconds: number | null } {
  if (platform === 'linux') {
    const stat = readStat(procRoot, pid);
    if (stat === null) return { cpuSeconds: null, childCpuSeconds: null };
    return { cpuSeconds: stat.ticks / USER_HZ, childCpuSeconds: stat.childTicks / USER_HZ };
  }
  return { cpuSeconds: parsePsDuration(time), childCpuSeconds: null };
}

/**
 * Reads the process table now. Null on Windows, when ps fails or times out, or when its output does not parse.
 */
export async function readProcessTable(deps: ProcessTableDeps = {}): Promise<Map<number, ProcessRow> | null> {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') return null;
  const run = deps.run ?? defaultRun;
  let stdout: string;
  try {
    ({ stdout } = await run('ps', PS_ARGS, {
      encoding: 'utf8',
      timeout: PROCESS_TABLE_TIMEOUT_MS,
      maxBuffer: PROCESS_TABLE_MAX_BUFFER_BYTES,
      env: { ...process.env, LC_ALL: 'C' },
    }));
  } catch {
    return null;
  }
  return parsePsTable(stdout, platform, deps.procRoot ?? '/proc');
}

/**
 * The tree of each root: every process in the table goes to the nearest ancestor (itself included) that is one of the
 * roots, and to none when no ancestor is. A process is counted once. The walk up the parents stops at a repeated PID, so a
 * parent loop cannot hang it. Each root key is present in the result, with its PIDs in ascending order.
 */
export function assignTrees(
  table: ReadonlyMap<number, ProcessRow>,
  roots: { key: string; pid: number }[],
): Map<string, number[]> {
  const trees = new Map<string, number[]>();
  const keyByPid = new Map<number, string>();
  for (const root of roots) {
    if (!trees.has(root.key)) trees.set(root.key, []);
    if (!keyByPid.has(root.pid)) keyByPid.set(root.pid, root.key);
  }
  for (const pid of [...table.keys()].sort((a, b) => a - b)) {
    const visited = new Set<number>();
    let current: number | undefined = pid;
    while (current !== undefined && !visited.has(current)) {
      visited.add(current);
      const key = keyByPid.get(current);
      if (key !== undefined) {
        trees.get(key)?.push(pid);
        break;
      }
      current = table.get(current)?.ppid;
    }
  }
  return trees;
}

/**
 * CPU percent of one core over the interval, summed over the PIDs that are in both samples with a CPU time in each and a
 * non-negative gain. A PID present in one sample only is left out. Null when the interval is not positive or no PID could be
 * measured.
 */
export function cpuPercent(
  before: ReadonlyMap<number, ProcessRow>,
  after: ReadonlyMap<number, ProcessRow>,
  pids: readonly number[],
  elapsedMs: number,
): number | null {
  if (!(elapsedMs > 0)) return null;
  let seconds = 0;
  let measured = false;
  for (const pid of pids) {
    const first = before.get(pid);
    const second = after.get(pid);
    if (!first || !second || first.cpuSeconds === null || second.cpuSeconds === null) continue;
    const gain = second.cpuSeconds - first.cpuSeconds;
    if (gain < 0) continue;
    seconds += gain;
    measured = true;
  }
  return measured ? (seconds / (elapsedMs / 1000)) * 100 : null;
}
