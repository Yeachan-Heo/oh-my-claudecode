// Session-start launches of the memory jobs. A snapshot is taken when the newest one of this checkout is older than the interval (OMC_MEMORY_BACKUP=1),
// and the watch roots are imported when OMC_MEMORY_WATCH_IMPORT=1 (their folders are in OMC_MEMORY_WATCH_ROOTS). Each job runs as a detached child of the omc CLI, and the hook does not
// wait for it. The snapshot name format is the one features/memory-bundle/backup.ts writes.
import { createHash } from 'node:crypto';
import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { memorySwitch } from './memory-switch.cjs';
import { checkoutIdentityOf } from './memory-root.mjs';
import { gitCommonDirOf, isHomeOrFilesystemRoot } from './memory-project.mjs';
import { findWorkspaceRoot, sessionAnchorOf, workspaceIdentifier } from './state-root.mjs';

const SNAPSHOT_FILE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.ndjson$/;
const HOUR_MS = 3_600_000;
const DEFAULT_INTERVAL_HOURS = 24;
/** Bytes read from the start of a snapshot to find its header line, as features/memory-bundle/backup.ts does. */
const HEADER_READ_BYTES = 64 * 1024;

/** The realpath of a path that exists, or null. */
function realpathOrNull(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * Whether `omcRoot` is the `.omc` of `projectRoot` itself, compared by realpath, as isOwnOmcRoot in features/memory-bundle/backup.ts decides it.
 * The `.omc` need not exist yet; its parent must.
 */
function isOwnOmcRoot(projectRoot, omcRoot) {
  const project = realpathOrNull(projectRoot);
  const parent = realpathOrNull(dirname(omcRoot));
  if (project === null || parent === null) return false;
  const given = realpathOrNull(omcRoot) ?? join(parent, basename(omcRoot));
  return given === join(project, '.omc');
}

/**
 * The header line of a snapshot as an object, or null when it cannot be read.
 */
function headerOf(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEADER_READ_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const header = JSON.parse(buffer.subarray(0, bytes).toString('utf8').split('\n', 1)[0]);
    return header !== null && typeof header === 'object' ? header : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The project directory of `directory`, as projectRootOf in features/memory-bundle/backup.ts resolves it: its session anchor (sessionAnchorOf: the
 * superproject of a submodule, unless OMC_STATE_DIR is set). Under OMC_MEMORY=1 an anchor that is the home directory or a filesystem root is no
 * project, so the directory itself is used. Synchronous, so the session start needs no built module.
 */
function projectDirOf(directory, env) {
  const anchor = sessionAnchorOf(directory);
  return memorySwitch('memory', env) && isHomeOrFilesystemRoot(anchor) ? directory : anchor;
}

/** The trimmed output of a git call run in `cwd`, or null when it fails. */
function gitTextOf(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: { ...process.env, LC_ALL: 'C' } }).trim();
  } catch {
    return null;
  }
}

/**
 * The project identifier of a project directory, as getProjectIdentifier in src/lib/worktree-paths.ts names it for the root the CLI resolves: the
 * workspace's identifier when the directory is in a workspace. Otherwise the name of its primary root (the parent of a common .git directory, else
 * the directory itself) with the hash of the origin URL, or of that root. The directory is the root, so no git top level is asked for again.
 */
function projectIdentifierSync(project, env) {
  const workspace = findWorkspaceRoot(project, env);
  if (workspace !== null) return workspaceIdentifier(workspace);
  const commonDir = gitTextOf(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const linked = commonDir !== null && basename(commonDir) === '.git' && !commonDir.includes(`${sep}.git${sep}modules`) && dirname(commonDir) !== project;
  const primary = linked ? dirname(commonDir) : project;
  const origin = gitTextOf(project, ['remote', 'get-url', 'origin']);
  const hash = createHash('sha256').update(origin || primary).digest('hex').slice(0, 16);
  return `${basename(primary).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`;
}

/** The SHA-256 (hex) of the realpath of a common git directory, as commonDirDigest in features/memory-bundle/backup.ts computes it. */
function commonDirDigest(commonDir) {
  return createHash('sha256').update(realpathOrNull(commonDir) ?? commonDir).digest('hex');
}

/**
 * The time of the newest regular snapshot of `checkout` taken in the project `projectId`, under `memoryOmc` (the .omc of the memory), in epoch
 * milliseconds, or null when there is none. `here` is the digest of this clone's common git directory, or undefined outside git. A snapshot without
 * a checkout field is the checkout's own when OMC_MEMORY is off, since there every checkout keeps its own memory; under OMC_MEMORY=1 it is the main
 * worktree's (`.`), as in backup.ts. A snapshot of another project, a snapshot of another clone sharing the folder (its digest differs from `here`),
 * or one whose header cannot be read, does not count.
 */
export function newestSnapshotTime(memoryOmc, checkout, projectId, here, env = process.env) {
  const dir = join(memoryOmc, 'backups', 'memory');
  if (!existsSync(dir)) return null;
  const unnamedIsOwn = !memorySwitch('memory', env);
  let newest = null;
  for (const file of readdirSync(dir)) {
    const match = SNAPSHOT_FILE.exec(file);
    if (!match) continue;
    const time = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
    if (newest !== null && time <= newest) continue;
    const header = headerOf(join(dir, file));
    if (header === null || header.projectId !== projectId) continue;
    if (typeof header.gitCommonDirSha256 === 'string' && header.gitCommonDirSha256 !== here) continue;
    const own = typeof header.checkout === 'string' ? header.checkout === checkout : unnamedIsOwn || checkout === '.';
    if (own) newest = time;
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
  // The project directory is resolved once: the checkout, the digest and the project identifier all belong to the root the CLI snapshots.
  const project = projectDirOf(projectRoot, env);
  // A checkout git cannot name (a linked worktree moved by mv) is the `.` checkout only without OMC_MEMORY and in the project's own .omc, as
  // backup.ts decides it. Under OMC_MEMORY=1, or in a folder shared with other checkouts, such a checkout is not snapshotted. Without OMC_MEMORY
  // the project directory is the anchor, so the .omc is the project's own when it sits in the project directory.
  const checkout = checkoutIdentityOf(project) ?? (memorySwitch('memory', env) || !isOwnOmcRoot(project, memoryOmc) ? null : '.');
  if (checkout === null) return false;
  // The digest and the project identifier are asked of git only when the snapshot folder exists: without it there is no snapshot to compare with.
  let newest = null;
  if (existsSync(join(memoryOmc, 'backups', 'memory'))) {
    const commonDir = gitCommonDirOf(project);
    const here = commonDir === null ? undefined : commonDirDigest(commonDir);
    newest = newestSnapshotTime(memoryOmc, checkout, projectIdentifierSync(project, env), here, env);
  }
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
