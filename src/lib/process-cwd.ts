import { execFileSync } from 'node:child_process';
import { readdirSync, readlinkSync, statSync } from 'node:fs';

const LSOF_TIMEOUT_MS = 5_000;
const DELETED_SUFFIX = ' (deleted)';

/**
 * Working directories of the other processes on this machine, or null when they cannot be listed.
 * Linux reads /proc/<pid>/cwd; macOS asks lsof; other platforms are not supported and return null.
 */
export function processCwds(): string[] | null {
  if (process.platform === 'linux') return linuxProcessCwds();
  if (process.platform === 'darwin') return darwinProcessCwds();
  return null;
}

function linuxProcessCwds(): string[] | null {
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return null;
  }
  const self = String(process.pid);
  const cwds: string[] = [];
  for (const pid of pids) {
    if (pid === self) continue;
    try {
      cwds.push(stripDeletedSuffix(readlinkSync(`/proc/${pid}/cwd`)));
    } catch (error) {
      // A process that exited, a kernel thread, or another user's process cannot hold a copy of ours.
      // Our own process that cannot be inspected leaves the list incomplete, so the check is unavailable.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || !isOwnedByCurrentUser(pid)) continue;
      return null;
    }
  }
  return cwds;
}

function isOwnedByCurrentUser(pid: string): boolean {
  try {
    return statSync(`/proc/${pid}`).uid === process.getuid?.();
  } catch {
    return false;
  }
}

/** The kernel appends this to the cwd of a process whose directory was removed; the directory is still in use. */
function stripDeletedSuffix(path: string): string {
  return path.endsWith(DELETED_SUFFIX) ? path.slice(0, -DELETED_SUFFIX.length) : path;
}

function darwinProcessCwds(): string[] | null {
  let output: string;
  try {
    output = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fpn'], {
      encoding: 'utf8',
      timeout: LSOF_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error) {
    // lsof exits 1 when some processes are not visible to this user and still prints the rest.
    const partial = error as { status?: unknown; stdout?: unknown };
    if (partial.status !== 1 || typeof partial.stdout !== 'string') return null;
    output = partial.stdout;
  }
  const self = String(process.pid);
  const cwds: string[] = [];
  let pid = '';
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      pid = line.slice(1);
    } else if (line.startsWith('n') && pid !== self) {
      cwds.push(line.slice(1));
    }
  }
  return cwds;
}
