// Session-start launches of the memory jobs. A snapshot is taken when the newest one of this checkout is older than the interval (OMC_MEMORY_BACKUP=1),
// and the watch roots are imported when OMC_MEMORY_WATCH_IMPORT=1 (their folders are in OMC_MEMORY_WATCH_ROOTS). Each job runs as a detached child of the omc CLI, and the hook does not
// wait for it. The snapshot name format is the one features/memory-bundle/backup.ts writes.
import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SNAPSHOT_FILE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.ndjson$/;
const HOUR_MS = 3_600_000;
const DEFAULT_INTERVAL_HOURS = 24;
/** Bytes read from the start of a snapshot to find its header line, as features/memory-bundle/backup.ts does. */
const HEADER_READ_BYTES = 64 * 1024;

function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * The checkout a directory works in, named as features/memory-bundle/backup.ts names it (checkoutIdentityOf): the git directory relative to the
 * directory all checkouts of the repository share, `.` for the main worktree and outside git, `worktrees/<name>` for a linked worktree.
 */
export function checkoutIdentityOf(projectRoot) {
  let output;
  try {
    output = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 2000,
    });
  } catch {
    return '.';
  }
  const [gitDir, commonDir] = output.split(/\r?\n/, 2);
  if (!gitDir || !commonDir) return '.';
  const git = canonicalPath(resolve(projectRoot, gitDir));
  const common = canonicalPath(resolve(projectRoot, commonDir));
  return git === common ? '.' : relative(common, git).split(sep).join('/');
}

/** The checkout a snapshot was taken in, from its header line: `.` when the header has none, null when it cannot be read. */
function checkoutOfSnapshot(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEADER_READ_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const header = JSON.parse(buffer.subarray(0, bytes).toString('utf8').split('\n', 1)[0]);
    return typeof header.checkout === 'string' ? header.checkout : '.';
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The time of the newest regular snapshot of `checkout` under `memoryOmc` (the .omc of the memory), in epoch milliseconds, or null when there is none. */
export function newestSnapshotTime(memoryOmc, checkout) {
  const dir = join(memoryOmc, 'backups', 'memory');
  if (!existsSync(dir)) return null;
  let newest = null;
  for (const file of readdirSync(dir)) {
    const match = SNAPSHOT_FILE.exec(file);
    if (!match) continue;
    const time = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
    if (newest !== null && time <= newest) continue;
    if (checkoutOfSnapshot(join(dir, file)) === checkout) newest = time;
  }
  return newest;
}

function intervalHours(env) {
  const raw = String(env.OMC_MEMORY_BACKUP_INTERVAL_HOURS ?? '').trim();
  const value = raw === '' ? DEFAULT_INTERVAL_HOURS : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_INTERVAL_HOURS;
}

function launchCli(args, { env, spawn }) {
  try {
    const cli = fileURLToPath(new URL('../../bridge/cli.cjs', import.meta.url));
    const child = spawn(process.execPath, [cli, ...args], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    // spawn reports most failures through an async 'error' event; the hook must not fail on it.
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts a snapshot of the project memory set when OMC_MEMORY_BACKUP=1 and the newest snapshot is at least one interval old (or
 * there is none). `memoryOmc` is the .omc of the memory location; null when that location is refused, and then no snapshot is started.
 * Returns true when a child was started.
 */
export function startMemoryBackupInBackground({ projectRoot, memoryOmc, env = process.env, now = Date.now(), spawn = spawnChild }) {
  if (env.OMC_MEMORY_BACKUP !== '1' || env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  if (memoryOmc === null) return false;
  const newest = newestSnapshotTime(memoryOmc, checkoutIdentityOf(projectRoot));
  if (newest !== null && now - newest < intervalHours(env) * HOUR_MS) return false;
  // --if-due: the child checks the interval again under the snapshot lock, so sessions that start together take one snapshot.
  return launchCli(['memory', 'backup', 'run', '--if-due', '--project', projectRoot], { env, spawn });
}

/**
 * Starts the import of the watch roots of the project when OMC_MEMORY_WATCH_IMPORT=1 and OMC_MEMORY_WATCH_ROOTS is set. The import writes
 * wiki pages, so it has its own switch, off by default. Returns true when a child was started.
 */
export function startWatchRootsInBackground({ directory, env = process.env, spawn = spawnChild }) {
  if (env.OMC_MEMORY_WATCH_IMPORT !== '1') return false;
  if (String(env.OMC_MEMORY_WATCH_ROOTS ?? '').trim() === '' || env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  return launchCli(['memory', 'import', '--from', 'watch', '--project', directory], { env, spawn });
}
