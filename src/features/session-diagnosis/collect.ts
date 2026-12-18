/**
 * Read-only evidence about Claude Code session processes, for `omc session stuck`.
 *
 * Linux only: it reads /proc and runs `claude agents --json` and `ss`. Nothing here sends a signal,
 * and every command runs without a shell, from fixed argument lists.
 */

import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

export interface SessionRunnerResult {
  status: number | null;
  stdout: string;
}

export type SessionRunner = (cmd: string, args: string[]) => SessionRunnerResult;

/** Real runner: a bounded spawn with no shell. A command that cannot start reports a null status. */
export const defaultSessionRunner: SessionRunner = (cmd, args) => {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000, windowsHide: true });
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
