/**
 * Reads a process's scheduler state: /proc/<pid>/stat, wchan and status when a proc root is given (Linux),
 * or `ps` otherwise (macOS). Read-only; a process that does not exist gives null.
 */

import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

export interface ProcessSample {
  pid: number;
  /** Scheduler state letter (R, S, D, T, Z, ...), or null when unknown. */
  state: string | null;
  /** Kernel wait channel (Linux only), or null. */
  wchan: string | null;
  /** User plus system CPU time: clock ticks on Linux, hundredths of a second on macOS. Compare samples of one process only. */
  cpuTicks: number;
  rssKb: number | null;
  sampledAt: number;
}

/** `procRoot` is the proc filesystem to read (Linux); pass null to ask `ps` instead. */
export function sampleProcess(
  pid: number,
  procRoot: string | null = "/proc",
  now: number = Date.now(),
): ProcessSample | null {
  return procRoot === null ? samplePs(pid, now) : sampleProc(pid, procRoot, now);
}

function sampleProc(pid: number, procRoot: string, now: number): ProcessSample | null {
  const directory = join(procRoot, String(pid));
  let stat: string;
  try {
    stat = readFileSync(join(directory, "stat"), "utf-8");
  } catch {
    return null;
  }
  // The command name sits in parentheses and may contain spaces; the fields after the last ')' start at state.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return {
    pid,
    state: fields[0] || null,
    wchan: readText(join(directory, "wchan")) || null,
    cpuTicks: utime + stime,
    rssKb: readRssKb(join(directory, "status")),
    sampledAt: now,
  };
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf-8").trim();
  } catch {
    return null;
  }
}

function readRssKb(statusPath: string): number | null {
  const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(readText(statusPath) ?? "");
  return match ? Number(match[1]) : null;
}

function samplePs(pid: number, now: number): ProcessSample | null {
  let output: string;
  try {
    output = execFileSync("ps", ["-o", "cputime=,state=,rss=", "-p", String(pid)], {
      encoding: "utf-8",
      timeout: 2000,
    }).trim();
  } catch {
    return null;
  }
  const match = /^(\S+)\s+(\S+)\s+(\d+)$/.exec(output);
  if (!match) return null;
  return {
    pid,
    state: match[2],
    wchan: null,
    cpuTicks: Math.round(parseCpuTime(match[1]) * 100),
    rssKb: Number(match[3]),
    sampledAt: now,
  };
}

/** Parses ps cputime: [[dd-]hh:]mm:ss[.ff]. */
function parseCpuTime(text: string): number {
  const dash = text.indexOf("-");
  const days = dash === -1 ? 0 : Number(text.slice(0, dash));
  const clock = dash === -1 ? text : text.slice(dash + 1);
  const seconds = clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return days * 86400 + seconds;
}
