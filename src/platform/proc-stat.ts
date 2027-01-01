/**
 * Reads the /proc/<pid>/stat fields that the process readers share. Linux only: other hosts never reach these reads.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

export interface ProcStat {
  state: string;
  ppid: number;
  /** utime + stime, in clock ticks. */
  ticks: number;
  /** cutime + cstime: the CPU time of the children the process has already waited for, in clock ticks. */
  childTicks: number;
  /** starttime, in clock ticks since boot. */
  startTicks: number;
}

/** The fields of /proc/<pid>/stat, or null when the process is gone or the line does not parse. */
export function readStat(procRoot: string, pid: number): ProcStat | null {
  let text: string;
  try {
    text = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
  } catch {
    return null;
  }
  // The command name sits in parentheses and may hold spaces or parentheses: the last `)` ends it.
  const close = text.lastIndexOf(')');
  const fields = close < 0 ? [] : text.slice(close + 2).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const stat: ProcStat = {
    state: fields[0],
    ppid: Number(fields[1]),
    // Fields 14-15 and 16-17 of the line; fields[0] is field 3, so field N is fields[N - 3].
    ticks: Number(fields[11]) + Number(fields[12]),
    childTicks: Number(fields[13]) + Number(fields[14]),
    startTicks: Number(fields[19]),
  };
  return [stat.ppid, stat.ticks, stat.childTicks, stat.startTicks].every(Number.isFinite) ? stat : null;
}
