import { execFileSync } from 'node:child_process';
import { readdirSync, readlinkSync, statSync } from 'node:fs';

const LSOF_TIMEOUT_MS = 5_000;
const DELETED_SUFFIX = ' (deleted)';

export interface ProcessCwds {
  /** Working directories that could be read. */
  cwds: string[];
  /** False when some process could not be listed, so `cwds` may miss a directory in use. */
  complete: boolean;
}

/**
 * Working directories of the other processes on this machine. Linux reads /proc/<pid>/cwd; macOS asks lsof;
 * other platforms list nothing and are incomplete. A process of another user that cannot be read is not a gap.
 */
export function processCwds(): ProcessCwds {
  if (process.platform === 'linux') return linuxProcessCwds();
  if (process.platform === 'darwin') return darwinProcessCwds();
  return { cwds: [], complete: false };
}

function linuxProcessCwds(): ProcessCwds {
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return { cwds: [], complete: false };
  }
  const self = String(process.pid);
  const cwds: string[] = [];
  let complete = true;
  for (const pid of pids) {
    if (pid === self) continue;
    try {
      cwds.push(stripDeletedSuffix(readlinkSync(`/proc/${pid}/cwd`)));
    } catch (error) {
      // A process that exited, a kernel thread, or another user's process cannot hold a copy of ours.
      // Our user's process that cannot be inspected may, so the list is incomplete; the others are still collected.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || !isOwnedByCurrentUser(pid)) continue;
      complete = false;
    }
  }
  return { cwds, complete };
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

function darwinProcessCwds(): ProcessCwds {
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
    if (partial.status !== 1 || typeof partial.stdout !== 'string') return { cwds: [], complete: false };
    output = partial.stdout;
  }
  const self = String(process.pid);
  const cwds: string[] = [];
  let listed = false;
  let pid = '';
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      pid = line.slice(1);
      listed = true;
    } else if (line.startsWith('n') && pid !== self) {
      cwds.push(line.slice(1));
    }
  }
  // Our own process is always listed, so output without any process line means lsof listed nothing.
  return { cwds, complete: listed };
}
