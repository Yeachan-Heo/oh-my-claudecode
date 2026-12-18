/**
 * `omc session stuck [target]`: read-only diagnosis of Claude Code sessions that look stuck.
 *
 * - A target made only of digits is a PID and is diagnosed alone.
 * - Any other text is a description of the symptom. It is printed, never passed to a command.
 * - With no target every session that `claude agents --json` lists is diagnosed.
 *
 * The command never sends a signal. It reads /proc, so it runs on Linux only.
 */

import { defaultSessionRunner, listSessions, readStat, type SessionRunner } from '../../features/session-diagnosis/collect.js';

export interface SessionStuckDeps {
  procRoot?: string;
  platform?: NodeJS.Platform;
  runner?: SessionRunner;
  write?: (line: string) => void;
}

/** Resolves to the process exit code: 0 done, 1 the target is missing or unreadable, 2 unsupported platform. */
export async function sessionStuckCommand(target: string | undefined, deps: SessionStuckDeps = {}): Promise<number> {
  const write = deps.write ?? ((line: string) => console.log(line));
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    write('omc session stuck: unsupported platform (needs Linux /proc)');
    return 2;
  }
  const procRoot = deps.procRoot ?? '/proc';
  const runner = deps.runner ?? defaultSessionRunner;

  if (target !== undefined && /^\d+$/.test(target)) {
    const pid = Number(target);
    if (!Number.isSafeInteger(pid) || pid < 1 || readStat(procRoot, pid) === null) {
      write(`no process with pid ${target}`);
      return 1;
    }
    write(`pid ${pid}`);
    return 0;
  }

  const listing = listSessions(runner);
  if ('error' in listing) {
    write(`cannot list sessions: ${listing.error}`);
    return 1;
  }
  if (target !== undefined) write(`symptom: ${target}`);
  if (listing.sessions.length === 0) {
    write('no sessions listed');
    return 0;
  }
  for (const session of listing.sessions) write(`pid ${session.pid}`);
  return 0;
}
