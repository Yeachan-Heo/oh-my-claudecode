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
    ticks: Number(fields[11]) + Number(fields[12]),
    startTicks: Number(fields[19]),
  };
  return [stat.ppid, stat.ticks, stat.startTicks].every(Number.isFinite) ? stat : null;
}
