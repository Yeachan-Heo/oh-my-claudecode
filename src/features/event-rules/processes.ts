import { uptime } from 'node:os';
import { getProcessStartIdentitySync, isProcessAlive, killProcessTreeSync } from '../../platform/process-utils.js';

/** A process by its pid and start identity. `start` is null where the identity was not recorded. */
export interface ProcessId {
  readonly pid: number;
  readonly start: string | null;
}

/** `live`: the process runs as recorded. `dead`: it has ended, or its pid names another process. `unknown`: it cannot be told now. */
export type ProcessState = 'live' | 'dead' | 'unknown';

/** Whether the process group `pid` still has a member (POSIX). A group id stays in use while its group has members. */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Signals the process group led by `pid`. Windows ends the tree of the leader. */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    killProcessTreeSync(pid, signal);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group ended between the check and the signal.
  }
}

/**
 * The state of a process. With `group`, a leader that has ended is still `live` while its group has members (POSIX), unless the
 * leader was started before the last restart: a group that outlives such a leader may belong to another process. `startedAt` is the
 * start of the process in ms since the epoch. A live pid whose identity is not recorded or cannot be read is `unknown`: it is never
 * taken for the process.
 */
export function processState(id: ProcessId | null, group: boolean, startedAt?: number): ProcessState {
  if (id === null) return 'unknown';
  if (!isProcessAlive(id.pid)) {
    if (!group || process.platform === 'win32' || !groupAlive(id.pid)) return 'dead';
    return startedAt !== undefined && startedAt < Date.now() - uptime() * 1000 ? 'dead' : 'live';
  }
  const start = getProcessStartIdentitySync(id.pid);
  if (id.start === null || start === null) return 'unknown';
  return start === id.start ? 'live' : 'dead';
}
