/**
 * Read-only evidence about Claude Code session processes, for `omc session stuck`.
 *
 * Linux only: it reads /proc and runs `claude agents --json` and `ss`. Nothing here sends a signal,
 * and every command runs without a shell, from fixed argument lists.
 */

import { spawnSync } from 'child_process';
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'fs';
import { join } from 'path';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { getClaudeConfigDir } from '../../utils/config-dir.js';

// USER_HZ: clock ticks per second in /proc. It is 100 on every Linux architecture this runs on.
const CLK_TCK = 100;
// Two CPU deltas, each over one interval: the samples are the two readings after the first.
const DEFAULT_SAMPLE_MS = 1500;
// A session that is both asleep and this idle in both samples may be waiting on the network, so its connections are read.
export const IDLE_CPU_PERCENT = 1;
const LOG_TAIL_LINES = 200;
// The debug log can grow large: only its last bytes are read, enough for the last lines.
const LOG_TAIL_BYTES = 256 * 1024;
// Socket and session listings are read whole up to this size, so a long `ss` output is not lost to the 1 MiB default.
const SESSION_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
// A private key block (PEM, PGP or SSH2 style), recognised by its header and footer lines.
// Lazy type classes: each marker match ends at its own PRIVATE KEY, so a scan for the next marker is not hidden inside it.
const KEY_BEGIN_LINE = /-{4,5} ?BEGIN [A-Z0-9 -]*?PRIVATE KEY/;
const KEY_END_LINE = /-{4,5} ?END [A-Z0-9 -]*?PRIVATE KEY/;
// Stands in for the log lines after a key block that has no END line: they may be key material, so they are not shown.
const KEY_TAIL_HIDDEN = '[log tail hidden: a key block has no END line]';

export interface SessionRunnerResult {
  status: number | null;
  stdout: string;
}

export type SessionRunner = (cmd: string, args: string[]) => SessionRunnerResult;

/** Real runner: a bounded spawn with no shell. A command that cannot start reports a null status. */
export const defaultSessionRunner: SessionRunner = (cmd, args) => {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000, maxBuffer: SESSION_OUTPUT_MAX_BYTES, windowsHide: true });
  if (result.error) return { status: null, stdout: '' };
  return { status: result.status, stdout: result.stdout ?? '' };
};

export interface ListedSession {
  pid: number;
  sessionId?: string;
}

// A session id names a file under the debug directory, so only plain id characters are accepted.
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The sessions `claude agents --json` lists. It reads the same three output shapes the Jev pool counter reads.
 * An entry without a usable pid cannot be diagnosed, so it is skipped.
 */
export function listSessions(runner: SessionRunner): { sessions: ListedSession[] } | { error: string } {
  let result: SessionRunnerResult;
  try {
    result = runner('claude', ['agents', '--json']);
  } catch {
    return { error: 'command not runnable' };
  }
  if (result.status === null) return { error: 'command not runnable' };
  if (result.status !== 0) return { error: `exit ${result.status}` };

  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    return { error: 'not JSON' };
  }
  const record = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const positions: unknown[] | undefined = Array.isArray(data) ? data : [record?.agents, record?.sessions].find(Array.isArray);
  if (!positions) return { error: 'unknown output format' };

  const sessions: ListedSession[] = [];
  for (const item of positions) {
    const entry = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const pid = entry.pid;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) continue;
    const sessionId = entry.sessionId;
    sessions.push(typeof sessionId === 'string' && SAFE_SESSION_ID.test(sessionId) ? { pid, sessionId } : { pid });
  }
  return { sessions };
}

export interface ProcStat {
  state: string;
  ppid: number;
  /** utime + stime, in clock ticks. */
  ticks: number;
  /** starttime, in clock ticks since boot. */
  startTicks: number;
}

export interface ProcSample {
  state: string;
  /** CPU over the interval that ended at this sample, in percent of one core. */
  cpuPercent: number;
  rssKb: number;
}

export interface ChildEvidence {
  pid: number;
  ageSeconds: number;
  /** One entry per argument, as the kernel holds it. Not yet masked. */
  argv: string[];
}

export interface ProcessEvidence {
  pid: number;
  ppid: number;
  /** The command line as the kernel holds it: one entry per argument. Not yet masked. */
  argv: string[];
  samples: [ProcSample, ProcSample];
  children: ChildEvidence[];
  /** Established and other sockets owned by the process; null when the network check did not run or failed. */
  connections: number | null;
  /** The last lines of the session's debug log, masked for secrets; null without a session id or a log file. */
  logTail: string[] | null;
}

export interface CollectOptions {
  procRoot: string;
  runner: SessionRunner;
  sleep: (ms: number) => Promise<void>;
  /** Claude Code's configuration directory, where the debug log lives. Defaults to getClaudeConfigDir(). */
  configDir?: string;
  sessionId?: string;
  sampleMs?: number;
}

/** The fields of /proc/<pid>/stat this diagnosis reads, or null when the process is gone or the line does not parse. */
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

function readRssKb(procRoot: string, pid: number): number {
  try {
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(join(procRoot, String(pid), 'status'), 'utf8'));
    return match ? Number(match[1]) : 0; // kernel threads have no VmRSS
  } catch {
    return 0;
  }
}

function readArgv(procRoot: string, pid: number): string[] {
  try {
    return readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8').split('\0').filter((arg) => arg.length > 0);
  } catch {
    return [];
  }
}

/** System uptime in seconds, or null when /proc/uptime cannot be read. */
function readUptimeSeconds(procRoot: string): number | null {
  try {
    const uptime = Number(readFileSync(join(procRoot, 'uptime'), 'utf8').split(/\s+/)[0]);
    return Number.isFinite(uptime) ? uptime : null;
  } catch {
    return null;
  }
}

/** Direct children of a process, with the age of each. Without an uptime reading the age is 0: no claim is made. */
function listChildren(procRoot: string, pid: number): ChildEvidence[] {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const uptime = readUptimeSeconds(procRoot);
  const children: ChildEvidence[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const childPid = Number(entry);
    const stat = readStat(procRoot, childPid);
    if (!stat || stat.ppid !== pid) continue;
    const ageSeconds = uptime === null ? 0 : Math.max(0, Math.floor(uptime - stat.startTicks / CLK_TCK));
    children.push({ pid: childPid, ageSeconds, argv: readArgv(procRoot, childPid) });
  }
  return children;
}

/** Socket lines that `ss -tnp` attributes to the process, or null when `ss` fails. */
function countConnections(runner: SessionRunner, pid: number): number | null {
  let result: SessionRunnerResult;
  try {
    result = runner('ss', ['-tnp']);
  } catch {
    return null;
  }
  if (result.status !== 0) return null;
  const marker = `pid=${pid},`;
  return result.stdout.split('\n').filter((line) => line.includes(marker)).length;
}

/**
 * Lines of a window that opens inside a key block. When the first END line comes before the first BEGIN line (a BEGIN and
 * its END on one line count as BEGIN first), the lines before that END are the body of a block whose BEGIN is outside the
 * window: they are replaced by one mark, and the END line keeps only its text from END on, as the text before END is body too.
 */
function cutKeyBodyBeforeBegin(lines: string[]): string[] {
  const end = lines.findIndex((line) => KEY_END_LINE.test(line));
  if (end < 0) return lines;
  const begin = lines.findIndex((line) => KEY_BEGIN_LINE.test(line));
  if (begin >= 0 && begin < end) return lines;
  if (begin === end && lines[end].search(KEY_BEGIN_LINE) < lines[end].search(KEY_END_LINE)) return lines;
  const endLine = lines[end];
  return ['***', endLine.slice(endLine.search(KEY_END_LINE)), ...lines.slice(end + 1)];
}

/** Start of the last match of a key marker in the line, or -1. */
function lastMarkerIndex(line: string, marker: RegExp): number {
  const all = new RegExp(marker.source, 'g');
  let last = -1;
  for (let match = all.exec(line); match; match = all.exec(line)) last = match.index;
  return last;
}

/** A line that opens a key block: its last BEGIN line has no END after it on the same line. */
function opensKeyBlock(line: string): boolean {
  const begin = lastMarkerIndex(line, KEY_BEGIN_LINE);
  return begin >= 0 && lastMarkerIndex(line, KEY_END_LINE) < begin;
}

/** The text before the last BEGIN line is masked, the header is kept, and nothing after the header is kept. */
function keyBeginHeader(line: string): string {
  const begin = lastMarkerIndex(line, KEY_BEGIN_LINE);
  if (begin < 0) return '***';
  const header = KEY_BEGIN_LINE.exec(line.slice(begin))?.[0] ?? '***';
  return `${maskSecrets(line.slice(0, begin))}${header} ***`;
}

/**
 * Masks the window by parts. A key block runs from its BEGIN line to the first END line, and no other BEGIN line may come
 * before that END. Its lines are masked whole, whatever they contain. A BEGIN line with no such END hides the rest of the
 * window, since the lines after it may be key material; the last line says so.
 */
function maskWindow(lines: string[]): string[] {
  const masked: string[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.length > 0) masked.push(...maskSecrets(text.join('\n')).split('\n'));
    text = [];
  };
  let index = 0;
  while (index < lines.length) {
    if (!opensKeyBlock(lines[index])) {
      text.push(lines[index]);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < lines.length && !KEY_BEGIN_LINE.test(lines[end]) && !KEY_END_LINE.test(lines[end])) end += 1;
    if (end < lines.length && KEY_END_LINE.test(lines[end]) && !KEY_BEGIN_LINE.test(lines[end])) {
      // A closed block: maskSecrets masks from its BEGIN to its END and nothing else.
      text.push(...lines.slice(index, end + 1));
      index = end + 1;
      continue;
    }
    flush();
    masked.push(keyBeginHeader(lines[index]), KEY_TAIL_HIDDEN);
    return masked;
  }
  flush();
  return masked;
}

/**
 * The last lines of the session's debug log, masked for secrets before the last lines are taken, so a secret that
 * spans lines is masked whole. A log larger than the read window starts mid-line: that fragment is dropped after
 * masking, so a window with no line break yields nothing. The id is checked before it becomes a file name.
 */
function readLogTail(configDir: string, sessionId: string): string[] | null {
  if (!SAFE_SESSION_ID.test(sessionId)) return null;
  let text = '';
  let windowStart = 0;
  try {
    const fd = openSync(join(configDir, 'debug', `${sessionId}.txt`), 'r');
    try {
      const size = fstatSync(fd).size;
      windowStart = Math.max(0, size - LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(size - windowStart);
      readSync(fd, buffer, 0, buffer.length, windowStart);
      text = buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return [];
  const cut = cutKeyBodyBeforeBegin(lines);
  const masked = maskWindow(cut);
  // A window that starts mid-line has a fragment as its first line, and its output comes first. A cut that replaced the fragment
  // with its mark has no such output to drop.
  if (windowStart > 0 && cut === lines) masked.shift();
  return masked.slice(-LOG_TAIL_LINES);
}

/**
 * Three readings of one process, one interval apart: two CPU deltas, each one a sample. Returns null when the
 * process is gone at any reading. Nothing is signalled.
 */
export async function collectProcessEvidence(pid: number, options: CollectOptions): Promise<ProcessEvidence | null> {
  const sampleMs = options.sampleMs ?? DEFAULT_SAMPLE_MS;
  const readings: Array<{ stat: ProcStat; rssKb: number }> = [];
  for (let index = 0; index < 3; index += 1) {
    if (index > 0) await options.sleep(sampleMs);
    const stat = readStat(options.procRoot, pid);
    if (!stat) return null;
    readings.push({ stat, rssKb: readRssKb(options.procRoot, pid) });
  }

  const samples = [1, 2].map((index): ProcSample => ({
    state: readings[index].stat.state,
    cpuPercent: ((readings[index].stat.ticks - readings[index - 1].stat.ticks) / CLK_TCK / (sampleMs / 1000)) * 100,
    rssKb: readings[index].rssKb,
  })) as [ProcSample, ProcSample];

  const idle = samples.every((sample) => sample.state === 'S' && sample.cpuPercent < IDLE_CPU_PERCENT);
  return {
    pid,
    ppid: readings[2].stat.ppid,
    argv: readArgv(options.procRoot, pid),
    samples,
    children: listChildren(options.procRoot, pid),
    connections: idle ? countConnections(options.runner, pid) : null,
    logTail: options.sessionId === undefined ? null : readLogTail(options.configDir ?? getClaudeConfigDir(), options.sessionId),
  };
}
