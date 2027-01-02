/**
 * Memory snapshots: the memory set of a project, as the registry of stores (features/memory/stores.ts) takes it, written as a backup archive
 * (features/backup) under `<memory .omc>/backups/memory/` (memoryOmcRootOf). Each snapshot names its areas in a manifest. Snapshots are kept per count, listed with their
 * verification, restored with a pre-restore snapshot first, and their age decides when a session start takes a new one.
 * Every entry point takes a directory inside the project and works on the root of its working tree. A snapshot records the checkout it was
 * taken in by identity (checkoutIdentity), never by path, so a moved or cloned project keeps its checkout.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { type BackupFile, encodeBackup, isSafeArchivePath, parseBackup } from '../backup/index.js';
import { assertNoBlacklistedField, assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { memoryGuardEnabled } from '../../lib/memory-guard/config.js';
import { getNotepadPath } from '../../hooks/notepad/index.js';
import { getMemoryPath, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import { HISTORY_DIR } from '../../hooks/wiki/history.js';
import { getWikiDir } from '../../hooks/wiki/storage.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { checkoutIdentity, isHomeOrFilesystemRoot, resolveMemoryLocation } from '../../lib/memory-location.js';
import { getOmcRoot, getProjectIdentifier, getWorktreeRoot, OmcPaths, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { gitCommonDirOf } from '../../../scripts/lib/memory-project.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { eventsDbPath, vacuumEventsInto } from '../../../scripts/lib/observation-store.mjs';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { withStateFileLockAtPathSync } from '../../../scripts/lib/state-lock.mjs';
import { MEMORY_STORES } from '../memory/stores.js';
import { memoryOmcRootOf, projectMemoryRootOf, skillsDirOf } from './collect.js';

const DEFAULT_RETAIN = 7;
const DEFAULT_INTERVAL_HOURS = 24;
const HOUR_MS = 3_600_000;
const SNAPSHOT_NAME = /^(pre-restore-)?(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/;
const EVENTS_DB = 'observations/events.db';
const EVENTS_DB_WAL = `${EVENTS_DB}-wal`;
const RAW_COPY_ATTEMPTS = 5;
/** Bytes read from the start of a snapshot to find its header line; a header is a few hundred bytes. */
const HEADER_READ_BYTES = 64 * 1024;

export interface MemoryBackupSettings {
  /** Snapshots kept of each kind (regular and pre-restore). */
  retain: number;
  /** Hours between two snapshots taken at session start. */
  intervalHours: number;
}

function positiveNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive number`);
  return value;
}

/** Whole snapshot count of at least 1: 0.5 would floor to 0 and prune the snapshot just written. */
function retainCount(raw: string | undefined): number {
  const retain = Math.floor(positiveNumber(raw, DEFAULT_RETAIN, 'OMC_MEMORY_BACKUP_RETAIN'));
  if (retain < 1) throw new RangeError('OMC_MEMORY_BACKUP_RETAIN must be a whole number of at least 1');
  return retain;
}

/** OMC_MEMORY_BACKUP_RETAIN (default 7) and OMC_MEMORY_BACKUP_INTERVAL_HOURS (default 24). */
export function memoryBackupSettings(env: NodeJS.ProcessEnv = process.env): MemoryBackupSettings {
  return {
    retain: retainCount(env.OMC_MEMORY_BACKUP_RETAIN),
    intervalHours: positiveNumber(env.OMC_MEMORY_BACKUP_INTERVAL_HOURS, DEFAULT_INTERVAL_HOURS, 'OMC_MEMORY_BACKUP_INTERVAL_HOURS'),
  };
}

/** Whether automatic snapshots at session start are on (OMC_MEMORY_BACKUP=1). */
export function backupSwitchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_MEMORY_BACKUP === '1';
}

/** The snapshot name of an instant: its ISO time with `:` and `.` replaced, so it is a file name. Sorts in time order. */
export function snapshotName(at: Date): string {
  return at.toISOString().replace(/[:.]/g, '-');
}

/** The time of a snapshot name (with or without the pre-restore prefix), in epoch milliseconds, or null for another name. */
export function snapshotTime(name: string): number | null {
  const match = SNAPSHOT_NAME.exec(name);
  if (!match) return null;
  const [, , stamp] = match;
  return new Date(`${stamp.slice(0, 10)}T${stamp.slice(11, 13)}:${stamp.slice(14, 16)}:${stamp.slice(17, 19)}.${stamp.slice(20, 23)}Z`).getTime();
}

export function snapshotDir(omcRoot: string): string {
  return join(omcRoot, 'backups', 'memory');
}

export interface SnapshotFile {
  /** The snapshot name, as `backup list` prints it. */
  name: string;
  path: string;
  time: number;
  preRestore: boolean;
}

/** The snapshots of a project, newest first. */
export function listSnapshotFiles(omcRoot: string): SnapshotFile[] {
  return listSnapshotFilesIn(snapshotDir(omcRoot));
}

/** The snapshots in a snapshot folder, newest first. */
export function listSnapshotFilesIn(dir: string): SnapshotFile[] {
  if (!existsSync(dir)) return [];
  const found: SnapshotFile[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ndjson')) continue;
    const name = file.slice(0, -'.ndjson'.length);
    const time = snapshotTime(name);
    if (time === null) continue;
    found.push({ name, path: join(dir, file), time, preRestore: name.startsWith('pre-restore-') });
  }
  return found.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/** The realpath of a path that exists, or null. */
function realpathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * Whether `omcRoot` is the `.omc` of `projectRoot` itself, compared by realpath. The `.omc` need not exist yet; its parent must. A folder that
 * other checkouts or projects can use (OMC_STATE_DIR, a workspace marker) is not the project's own, and neither is a `.omc` that links elsewhere.
 */
function isOwnOmcRoot(projectRoot: string, omcRoot: string): boolean {
  const project = realpathOrNull(projectRoot);
  const parent = realpathOrNull(dirname(omcRoot));
  if (project === null || parent === null) return false;
  const given = realpathOrNull(omcRoot) ?? join(parent, basename(omcRoot));
  return given === join(project, OmcPaths.ROOT);
}

/**
 * The checkout a directory works in, by identity (checkoutIdentity), or null when git cannot name it. A checkout git cannot name (a linked worktree
 * moved by mv) is the `.` checkout only without OMC_MEMORY and in the project's own .omc, where no other checkout keeps snapshots.
 */
function checkoutOrNull(projectRoot: string, env: NodeJS.ProcessEnv): string | null {
  const checkout = checkoutIdentity(projectRoot);
  if (checkout !== null) return checkout;
  return !memorySwitch('memory', env) && isOwnOmcRoot(projectRoot, memoryOmcRootOf(projectRoot)) ? '.' : null;
}

/**
 * The checkout a directory works in (checkoutOrNull). Otherwise it is refused: under OMC_MEMORY=1, or in a folder shared with other checkouts, its
 * snapshots would be filed among theirs, so nothing is written, restored or removed.
 */
function checkoutOrRefuse(projectRoot: string, env: NodeJS.ProcessEnv): string {
  const checkout = checkoutOrNull(projectRoot, env);
  if (checkout !== null) return checkout;
  throw new Error(`the checkout of ${projectRoot} cannot be told apart: git cannot read its repository, or its snapshots share a folder; nothing was written or removed. ${repairHintOf(projectRoot)}`);
}

/**
 * How to reach the snapshots of a checkout that git cannot name: repair its link to the repository, or list the snapshots with the main worktree
 * (`--project`), which lists the snapshots of every checkout of the project.
 */
function repairHintOf(projectRoot: string): string {
  const commonDir = gitCommonDirOf(projectRoot);
  const main = commonDir !== null && basename(commonDir) === '.git' ? dirname(commonDir) : null;
  const repair = `Run \`git worktree repair\` in ${projectRoot}, then retry.`;
  // A repository whose git directory is not named `.git` (--separate-git-dir) names no main worktree, so only its core.worktree can fix it.
  const separate = commonDir !== null && basename(commonDir) !== '.git' ? ' If the repository was created with --separate-git-dir, set `core.worktree` in it to its main worktree; `git worktree repair` does not set it.' : '';
  if (main === null) return `${repair}${separate}`;
  return `${repair} Until then, \`omc memory backup list --project ${main}\` lists its snapshots.`;
}

/**
 * The checkout a snapshot without the checkout field belongs to. Under OMC_MEMORY=1 the snapshots of every checkout of a project share one folder,
 * and the main worktree wrote them before the field existed. Without the switch each checkout keeps its own folder, so the snapshot is this checkout's.
 */
function legacyCheckoutOf(checkout: string, env: NodeJS.ProcessEnv): string {
  return memorySwitch('memory', env) ? '.' : checkout;
}

/** The header of a snapshot as an object, or null when it cannot be read. */
function headerOf(path: string): { projectId?: unknown; checkout?: unknown; gitCommonDirSha256?: unknown } | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEADER_READ_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const header: unknown = JSON.parse(buffer.subarray(0, bytes).toString('utf8').split('\n', 1)[0]);
    return header !== null && typeof header === 'object' ? (header as { projectId?: unknown; checkout?: unknown; gitCommonDirSha256?: unknown }) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The checkout a snapshot was taken in, from its header: `legacy` when the header has none (see legacyCheckoutOf), `?` when the header cannot
 * be read.
 */
function checkoutOfSnapshot(path: string, legacy: string): string {
  const header = headerOf(path);
  if (header === null) return '?';
  return typeof header.checkout === 'string' ? header.checkout : legacy;
}

/** A checkout identity as checkoutIdentity names it: an optional prefix (the checkout's path from the project root), then `.` or `worktrees/<name>`. */
const CHECKOUT_IDENTITY = /^(?:(.+):)?(\.|worktrees\/[^/]+)$/;

/** A linked worktree with no prefix: `worktrees/<name>`, the identity of a checkout under the memory root itself (a bare repository's worktree). */
const LINKED_WORKTREE_IDENTITY = /^worktrees\/[^/]+$/;

/** Whether a path is gone. Only a path that does not exist is: any other failure to read it means it still exists. */
function isGone(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** The SHA-256 (hex) of the realpath of a common git directory: the digest a snapshot header records (BackupHeader.gitCommonDirSha256). */
function commonDirDigest(commonDir: string): string {
  return createHash('sha256').update(realpathOrNull(commonDir) ?? commonDir).digest('hex');
}

/**
 * Whether a checkout of a snapshot is gone, judged in the repository it names. A prefix names the checkout's repository under `memoryRoot`, so
 * `a:worktrees/x` is the linked worktree `x` of the repository at `a`; the main worktree `.` is never gone. The snapshot's `digest` must be the
 * digest of the common git directory that the checkout's repository has here, and only then is a linked worktree gone when git keeps no
 * metadata for it. A snapshot without a digest, with another one, or in a repository that cannot be found or read is never gone: nothing is
 * removed as a removed checkout on that strength.
 */
function checkoutGone(checkout: string, digest: string | undefined, memoryRoot: string): boolean {
  const match = CHECKOUT_IDENTITY.exec(checkout);
  if (match === null || match[2] === '.' || digest === undefined) return false;
  const prefix: string | undefined = match[1];
  const root = prefix === undefined ? memoryRoot : join(memoryRoot, prefix);
  if (isGone(root)) return false;
  const commonDir = gitCommonDirOf(root);
  if (commonDir === null || commonDirDigest(commonDir) !== digest) return false;
  return isGone(join(commonDir, match[2]));
}

/**
 * The root that checkout identities of a project are named from (checkoutIdentity): the project root of its memory location. A home directory
 * or a filesystem root is refused as a project, but its snapshots are kept as the `.` checkout, so it is the root itself. Null when the location
 * is refused, so no checkout can be judged to be gone.
 */
function identityRootOf(projectRoot: string): string | null {
  if (isHomeOrFilesystemRoot(projectRoot)) return projectRoot;
  const location = resolveMemoryLocation(projectRoot, process.env);
  if (location.ok) return location.projectRoot;
  // A linked worktree moved by mv is refused by its location. Without OMC_MEMORY and with its own .omc it is the `.` checkout (checkoutOrNull),
  // so its snapshots keep their retention in that folder.
  return !memorySwitch('memory', process.env) && isOwnOmcRoot(projectRoot, memoryOmcRootOf(projectRoot)) ? projectRoot : null;
}

/**
 * The key a live snapshot is counted under: its checkout, or with its digest when another clone sharing the folder wrote it. `here` is the digest
 * of this clone's common git directory, undefined outside git. Retention (pruneSnapshots) and newestRegularOf both use this key.
 */
function liveKeyOf(checkout: string, digest: string | undefined, here: string | undefined): string {
  return digest !== undefined && digest !== here ? `${checkout}\0${digest}` : checkout;
}

/** The digest of the common git directory of a checkout, as a snapshot header records it, or undefined outside git. */
function digestOf(projectRoot: string): string | undefined {
  const commonDir = gitCommonDirOf(projectRoot);
  return commonDir === null ? undefined : commonDirDigest(commonDir);
}

/**
 * The newest regular snapshot of the project `projectId` taken in `checkout` by this clone (`here`, see liveKeyOf), or null. A snapshot of another
 * clone sharing the folder is not counted, so it does not delay this clone's own snapshot.
 */
function newestRegularOf(omcRoot: string, projectId: string, checkout: string, legacy: string, here: string | undefined): SnapshotFile | null {
  return listSnapshotFiles(omcRoot).find((snapshot) => {
    if (snapshot.preRestore) return false;
    const header = headerOf(snapshot.path);
    if (header === null || header.projectId !== projectId) return false;
    const digest = typeof header.gitCommonDirSha256 === 'string' ? header.gitCommonDirSha256 : undefined;
    const taken = typeof header.checkout === 'string' ? header.checkout : legacy;
    return liveKeyOf(taken, digest, here) === checkout;
  }) ?? null;
}

/**
 * The project of a snapshot: the root of the working tree that holds the directory, so a snapshot or a restore run from a
 * subdirectory covers the whole project. A directory outside git is its own project. Under OMC_MEMORY=1 a repository whose top level is
 * the home directory (a dotfiles repository) is no project: the directory is, as resolveMemoryLocation has it.
 */
function projectRootOf(directory: string): string {
  const dir = resolve(directory);
  const root = getWorktreeRoot(dir);
  if (root === null) return dir;
  if (memorySwitch('memory', process.env) && !resolveMemoryLocation(root).ok) return dir;
  return resolveToWorktreeRoot(dir);
}

/**
 * The project root of a snapshot, checked first: a refused memory location throws before anything is read or a directory is made there.
 */
function checkedProjectRootOf(directory: string): string {
  const projectRoot = projectRootOf(directory);
  projectMemoryRootOf(projectRoot);
  return projectRoot;
}

/**
 * The files of the memory set as they are now, by their archive path, led by the manifest. The areas the registry of stores takes are in it.
 * Reads the events database through VACUUM INTO. A refused memory location throws with its reason before anything is read.
 */
export function collectMemorySet(directory: string): BackupFile[] {
  const projectRoot = projectRootOf(directory);
  return memorySetOf(projectRoot, memoryOmcRootOf(projectRoot), new Set<string>());
}

/**
 * The memory set of a project with its events database taken from `eventsRoot`: the memory root for a snapshot, and the root a restore writes to for
 * its pre-restore snapshot, so that snapshot holds every database the restore replaces. The manifest names the events database as the project's only
 * when it is taken from the memory root under OMC_MEMORY=1; a restore reads that name back (eventsOfProjectOf). `kept` names areas a restore replaces,
 * which its pre-restore snapshot takes even where the registry leaves them out without the switch. Without the switch an area may be taken flat or left
 * out (Area.withoutSwitch); a flat area is named in the manifest's `flat`.
 */
function memorySetOf(projectRoot: string, eventsRoot: string, kept: ReadonlySet<string>): BackupFile[] {
  const stateRoot = getOmcRoot(projectRoot);
  const switchOn = memorySwitch('memory', process.env);
  // Without the switch an area is taken as the backup took it before the switch (Area.withoutSwitch), unless a restore replaces it (`kept`).
  const areas = areasOf().filter((area) => kept.has(area.id) || (isBackedUp(area.store) && (switchOn || area.withoutSwitch !== 'skip')));
  const flat = new Set(areas.filter((area) => !switchOn && !kept.has(area.id) && area.withoutSwitch === 'flat').map((area) => area.id));
  const manifest: { areas: string[]; flat?: string[]; events?: string } = { areas: areas.map((area) => area.id) };
  if (flat.size > 0) manifest.flat = [...flat];
  if (switchOn && eventsRoot === memoryOmcRootOf(projectRoot)) manifest.events = EVENTS_IN_MEMORY;
  const files: BackupFile[] = [{ path: MANIFEST, mode: 0o600, data: Buffer.from(`${JSON.stringify(manifest)}\n`) }];
  for (const area of areas) files.push(...filesOfArea(area, projectRoot, stateRoot, eventsRoot, flat.has(area.id)));
  return files;
}

/** The shape of the files an area takes: its own, or with `flat` only the top-level markdown files, as a folder was taken before the switch. */
function shapeOf(area: Area, flat: boolean): Pick<Area, 'recursive' | 'accepts'> {
  return flat ? { recursive: false, accepts: MARKDOWN } : area;
}

function filesOfArea(area: Area, projectRoot: string, stateRoot: string, eventsRoot: string, flat: boolean): BackupFile[] {
  const location = area.location(projectRoot, stateRoot, eventsRoot);
  if (area.single !== true) {
    const shape = shapeOf(area, flat);
    return folderFiles(location, area.archive, shape.recursive, shape.accepts);
  }
  if (!existsSync(location)) return [];
  if (area.database === true) return eventsDbFiles(location);
  return [{ path: area.archive, mode: statSync(location).mode & 0o777, data: readFileSync(location) }];
}

/**
 * The events database as a snapshot keeps it: a consistent copy from VACUUM INTO. A database that VACUUM INTO refuses (damaged, or
 * no SQLite engine to read it) is kept as its file bytes, with its write-ahead log: committed rows can exist only there.
 */
function eventsDbFiles(db: string): BackupFile[] {
  const copy = join(tmpdir(), `omc-memory-${randomUUID()}.db`);
  try {
    vacuumEventsInto(db, copy);
    return [{ path: EVENTS_DB, mode: 0o600, data: readFileSync(copy) }];
  } catch {
    return rawEventsDbFiles(db);
  } finally {
    rmSync(copy, { force: true });
  }
}

/** The bytes of a file, or none when it does not exist: a checkpoint can remove the log at any moment. */
function readIfPresent(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  }
}

/** The bytes of the database and its write-ahead log from one moment: read again while a writer or a checkpoint changes them. */
function rawEventsDbFiles(db: string): BackupFile[] {
  const wal = `${db}-wal`;
  const stamp = () => [db, wal].map((file) => {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : 'none';
  }).join('|');
  for (let attempt = 0; attempt < RAW_COPY_ATTEMPTS; attempt++) {
    const before = stamp();
    const data = readFileSync(db);
    const log = readIfPresent(wal);
    if (stamp() !== before) continue;
    const files: BackupFile[] = [{ path: EVENTS_DB, mode: 0o600, data }];
    if (log.length > 0) files.push({ path: EVENTS_DB_WAL, mode: 0o600, data: log });
    return files;
  }
  throw new Error(`the events database ${db} kept changing while it was copied; no snapshot was taken`);
}

/** The archive path of the manifest: the areas a snapshot holds, as `{ "areas": [...] }`. A snapshot without it is a legacy one (see Area.legacy). */
const MANIFEST = 'manifest.json';
/** The id of the area that holds the events database (observations). */
const EVENTS_AREA_ID = 'observations';
/** The manifest's `events` value when the events database is the project's, kept at the memory root (see restoreMemoryBackup). */
const EVENTS_IN_MEMORY = 'memory';

export const MARKDOWN = (relative: string): boolean => /^[^/]+\.md$/.test(relative);
export const ALL = (): boolean => true;
const NONE = (): boolean => false;
const JSON_FILE = (relative: string): boolean => /^[^/]+\.json$/.test(relative);
/** A cached session summary in .omc/state; the HUD's spawn stamp (session-summary-spawn-<id>.json) is not one. */
const SESSION_SUMMARY = (relative: string): boolean => /^session-summary-(?!spawn-).+\.json$/.test(relative);

/**
 * The files under a folder that pass the test, by their path relative to it, sorted. Subfolders are read only when `recursive`. A link is never
 * followed, neither a file nor a folder, so a link inside the folder cannot bring a file from outside it into a snapshot.
 */
export function listFiles(folder: string, recursive: boolean, accepts: (relative: string) => boolean): string[] {
  if (!existsSync(folder)) return [];
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name);
      const relative = prefix === '' ? name : `${prefix}/${name}`;
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (recursive) walk(file, relative);
      } else if (stat.isFile() && accepts(relative)) {
        found.push(relative);
      }
    }
  };
  walk(folder, '');
  return found;
}

/** The files of a folder that pass the test, as archive files: each path is `archive` followed by the path relative to the folder. */
export function folderFiles(folder: string, archive: string, recursive: boolean, accepts: (relative: string) => boolean): BackupFile[] {
  return listFiles(folder, recursive, accepts).map((relative) => {
    const file = join(folder, relative);
    return { path: `${archive}${relative}`, mode: statSync(file).mode & 0o777, data: readFileSync(file) };
  });
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Refuses a restore target that lies under a link inside its folder: writing it would reach outside the folder. The folder itself is not checked.
 */
export function assertNoLinkOnPath(folder: string, target: string): void {
  const inside = relative(folder, target);
  if (inside === '' || isAbsolute(inside) || inside.split(sep)[0] === '..') throw new Error(`${target} is outside ${folder}`);
  let current = folder;
  for (const part of inside.split(sep)) {
    current = join(current, part);
    if (isLink(current)) throw new Error(`refusing to restore ${target}: ${current} is a link`);
  }
}

/**
 * The stores a snapshot takes only under OMC_MEMORY=1. Without the switch they are left out, as they were before. A snapshot that already holds one
 * restores it without the switch: the restore places every area of the registry (areasOf), so it does not ask for the switch.
 */
const SWITCHED_STORES: ReadonlySet<string> = new Set(['wiki-claims', 'session-summaries', 'global-library']);

/**
 * Whether the registry of memory stores (features/memory/stores.ts) answers `yes` for the backup of the store, and the store is taken in this run
 * (SWITCHED_STORES). The global library answers through this too, so `backup run` writes no library snapshot without the switch.
 */
export function isBackedUp(store: string): boolean {
  if (SWITCHED_STORES.has(store) && !memorySwitch('memory', process.env)) return false;
  return MEMORY_STORES.some((entry) => entry.id === store && entry.backup.kind === 'yes');
}

/**
 * A part of the memory set: a folder whose files are listed (`accepts`, and `recursive` for subfolders), or a single file at `location`.
 * `store` names its registry entry; the area is in a snapshot only while the registry answers `yes` for that store. `legacy` says what a snapshot
 * without a manifest (written before the areas existed) holds of it: `always`; `present`, only when the snapshot holds a file of the area; or `none`.
 * `withoutSwitch` says how a snapshot taken without OMC_MEMORY=1 holds the area: `flat` (its top-level markdown files only, as the backup took a
 * skill folder before the switch) or `skip` (not at all). A manifest names the areas it holds flat in `flat`; a legacy snapshot holds its areas as a
 * snapshot without the switch does, so the skill folders it never held are left as they are. `own` is the restore gate: `observations` (the events database), `events` (the checkout's session summaries) or `skills`, see restoreMemoryBackup.
 */
interface Area {
  id: string;
  store: string;
  /** The archive path of a single file, or the prefix of the archive paths of a folder's files. */
  archive: string;
  /** The folder of the area, or for a single-file area the file itself. `eventsRoot` is the root of the events database (see restoreMemoryBackup). */
  location: (projectRoot: string, stateRoot: string, eventsRoot: string) => string;
  single?: boolean;
  /** The events database, which a snapshot keeps with its write-ahead log (eventsDbFiles). */
  database?: boolean;
  accepts: (relative: string) => boolean;
  recursive: boolean;
  legacy: 'always' | 'present' | 'none';
  withoutSwitch?: 'flat' | 'skip';
  own?: 'events' | 'observations' | 'skills';
}

/** The parts of the memory set, in the order a snapshot lists them. */
function areasOf(): Area[] {
  return [
    { id: 'wiki-pages', store: 'wiki', archive: 'wiki/', location: (root) => getWikiDir(root), accepts: MARKDOWN, recursive: false, legacy: 'always' },
    { id: 'wiki-history', store: 'wiki', archive: `wiki/${HISTORY_DIR}/`, location: (root) => join(getWikiDir(root), HISTORY_DIR), accepts: ALL, recursive: true, legacy: 'present' },
    { id: 'wiki-claims', store: 'wiki-claims', archive: 'wiki/claims/', location: (root) => join(getWikiDir(root), 'claims'), accepts: MARKDOWN, recursive: false, legacy: 'none' },
    { id: 'project-memory', store: 'project-memory', archive: 'project-memory.json', single: true, location: (root) => getMemoryPath(projectMemoryRootOf(root)), accepts: NONE, recursive: false, legacy: 'always' },
    { id: 'notepad', store: 'notepad', archive: 'notepad.md', single: true, location: (root) => getNotepadPath(root), accepts: NONE, recursive: false, legacy: 'always' },
    { id: EVENTS_AREA_ID, store: 'observations', archive: EVENTS_DB, single: true, database: true, location: (_root, _state, events) => eventsDbPath(events), accepts: NONE, recursive: false, legacy: 'always', own: 'observations' },
    { id: 'skills', store: 'skills', archive: 'skills/', location: (root) => skillsDirOf(root), accepts: ALL, recursive: true, legacy: 'always', withoutSwitch: 'flat', own: 'skills' },
    { id: 'agents-skills', store: 'skills', archive: 'agents-skills/', location: (root) => join(root, '.agents', 'skills'), accepts: ALL, recursive: true, legacy: 'none', withoutSwitch: 'skip', own: 'skills' },
    { id: 'session-summaries', store: 'session-summaries', archive: 'sessions/', location: (_root, state) => join(state, 'sessions'), accepts: JSON_FILE, recursive: false, legacy: 'none', own: 'events' },
    { id: 'session-summary-cache', store: 'session-summaries', archive: 'state/', location: (_root, state) => join(state, 'state'), accepts: SESSION_SUMMARY, recursive: false, legacy: 'none', own: 'events' },
  ];
}

/**
 * Keeps the newest `retain` snapshots of each kind for each checkout that exists, so a checkout that takes snapshots often cannot remove the
 * only snapshot another checkout has. A checkout that is gone (a removed linked worktree, judged by checkoutGone) keeps only its newest snapshot.
 * Removes the rest.
 * Only the snapshots of the project `projectId` are counted or removed, plus those of a linked worktree under `memoryRoot` that is gone: the
 * linked worktrees of one repository share a memory folder and each has its own project identifier, so their snapshots would stay forever.
 * A folder outside git, a home directory and a filesystem root can share one `.omc`, and each keeps its own snapshots there. `memoryRoot` is the
 * root of the checkout identities (identityRootOf); when it is unknown nothing is removed.
 * `here` is the digest of this checkout's common git directory (undefined outside git). A live snapshot with another digest counts apart, under its
 * digest, so a clone that shares the folder cannot use up this checkout's retention. A snapshot without a digest, or with this one, counts under
 * its checkout as before, so the first snapshot of this checkout shares the count with the snapshots it had before the digest existed.
 */
function pruneSnapshots(omcRoot: string, retain: number, legacy: string, projectId: string, memoryRoot: string | null, here: string | undefined): void {
  if (memoryRoot === null) return;
  const goneByKey = new Map<string, boolean>();
  const goneOf = (checkout: string, digest: string | undefined): boolean => {
    const key = `${checkout}\0${digest ?? ''}`;
    let known = goneByKey.get(key);
    if (known === undefined) {
      known = checkoutGone(checkout, digest, memoryRoot);
      goneByKey.set(key, known);
    }
    return known;
  };
  const candidates: Array<{ snapshot: SnapshotFile; key: string; gone: boolean }> = [];
  for (const snapshot of listSnapshotFiles(omcRoot)) { // newest first
    const header = headerOf(snapshot.path);
    if (header === null) continue;
    const checkout = typeof header.checkout === 'string' ? header.checkout : legacy;
    const digest = typeof header.gitCommonDirSha256 === 'string' ? header.gitCommonDirSha256 : undefined;
    const own = header.projectId === projectId;
    if (!own && !LINKED_WORKTREE_IDENTITY.test(checkout)) continue;
    const checkoutIsGone = goneOf(checkout, digest);
    // A removed checkout counts apart from a live one with the same name, which another clone sharing this folder may have.
    const key = checkoutIsGone ? `${checkout}\0${digest ?? ''}` : liveKeyOf(checkout, digest, here);
    if (own || checkoutIsGone) candidates.push({ snapshot, key, gone: checkoutIsGone });
  }
  for (const preRestore of [false, true]) {
    const seen = new Map<string, number>();
    for (const { snapshot, key, gone: checkoutIsGone } of candidates) {
      if (snapshot.preRestore !== preRestore) continue;
      const before = seen.get(key) ?? 0;
      seen.set(key, before + 1);
      if (before >= (checkoutIsGone ? 1 : retain)) unlinkSync(snapshot.path);
    }
  }
}

export interface RunBackupOptions {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  prefix?: 'pre-restore-' | '';
}

export interface RunBackupResult {
  name: string;
  path: string;
  records: number;
  files: number;
}

/** Snapshots of one project are taken one at a time: the lock lives beside the snapshots, not inside them. */
export function withSnapshotLock<T>(omcRoot: string, fn: () => T): T {
  const lock = withStateFileLockAtPathSync(join(omcRoot, 'backups', 'memory.lock'), fn);
  if (!lock.acquired) throw new Error('the snapshot lock could not be taken; another memory backup is running');
  return lock.value as T;
}

function writeSnapshot(projectRoot: string, options: RunBackupOptions, env: NodeJS.ProcessEnv, now: Date, checkout: string, eventsRoot: string, kept: ReadonlySet<string>): RunBackupResult {
  const { retain } = memoryBackupSettings(env);
  const omcRoot = memoryOmcRootOf(projectRoot);
  const dir = snapshotDir(omcRoot);
  mkdirSync(dir, { recursive: true });
  const name = `${options.prefix ?? ''}${snapshotName(now)}`;
  const path = join(dir, `${name}.ndjson`);
  if (existsSync(path)) throw new Error(`snapshot ${name} already exists`);
  const files = memorySetOf(projectRoot, eventsRoot, kept);
  const projectId = getProjectIdentifier(projectRoot, env);
  const digest = digestOf(projectRoot);
  const encoded = encodeBackup({
    createdAt: now.toISOString(),
    omcVersion: getRuntimePackageVersion(),
    projectId,
    checkout,
    ...(digest === undefined ? {} : { gitCommonDirSha256: digest }),
  }, files);
  // Written under a temporary name and renamed, so a snapshot that is listed is always whole.
  const temp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(temp, encoded.text, { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
  pruneSnapshots(omcRoot, retain, legacyCheckoutOf(checkout, env), projectId, identityRootOf(projectRoot), digest);
  return { name, path, records: encoded.records, files: files.length };
}

/** Writes a snapshot of the memory set and applies the retention. The snapshot name is the time, so it must be new. */
export function runMemoryBackup(options: RunBackupOptions): RunBackupResult {
  return takeSnapshot(options);
}

/**
 * Writes a snapshot with its events database taken from `eventsRoot`, or from the memory root when none is given. A restore passes the root it writes
 * to, so its pre-restore snapshot holds the database the restore replaces.
 */
function takeSnapshot(options: RunBackupOptions, eventsRoot?: string, kept: ReadonlySet<string> = new Set<string>()): RunBackupResult {
  const projectRoot = checkedProjectRootOf(options.projectRoot);
  const env = options.env ?? process.env;
  // Checked before the lock, so a refused checkout writes nothing, not even the lock file.
  const checkout = checkoutOrRefuse(projectRoot, env);
  const memoryRoot = memoryOmcRootOf(projectRoot);
  return withSnapshotLock(memoryRoot, () => writeSnapshot(projectRoot, options, env, options.now ?? new Date(), checkout, eventsRoot ?? memoryRoot, kept));
}

/**
 * Writes a snapshot only when the newest regular one of this checkout in this clone is at least one interval old. The check runs under the snapshot lock, so sessions
 * that start together take one snapshot between them. Returns null when no snapshot was due.
 */
export function runMemoryBackupIfDue(options: RunBackupOptions): RunBackupResult | null {
  const projectRoot = checkedProjectRootOf(options.projectRoot);
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const omcRoot = memoryOmcRootOf(projectRoot);
  const checkout = checkoutOrRefuse(projectRoot, env);
  return withSnapshotLock(omcRoot, () => {
    const newest = newestRegularOf(omcRoot, getProjectIdentifier(projectRoot, env), checkout, legacyCheckoutOf(checkout, env), digestOf(projectRoot));
    if (newest && now.getTime() - newest.time < memoryBackupSettings(env).intervalHours * HOUR_MS) return null;
    return writeSnapshot(projectRoot, options, env, now, checkout, omcRoot, new Set<string>());
  });
}

export interface SnapshotStatus {
  name: string;
  /** The checkout the snapshot was taken in, as checkoutIdentity names it. */
  checkout: string;
  /** True when the snapshot names another project identifier: retention neither counts nor removes it (see the backup retention). */
  otherProject: boolean;
  bad: boolean;
  reason?: string;
}

/** Why a snapshot fails its verification, or null when it passes. */
export function snapshotFault(snapshot: SnapshotFile): string | null {
  try {
    parseBackup(readFileSync(snapshot.path, 'utf8'));
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The .omc folder that holds the snapshots of a project, and the lock beside them. */
export function snapshotRootOf(directory: string): string {
  return memoryOmcRootOf(checkedProjectRootOf(directory));
}

/**
 * Every snapshot in the snapshot folder of the project, newest first, with its checkout and whether its verification passes. A checkout git cannot
 * name is not refused here: its snapshots without a checkout field are listed as `?`.
 */
export function listMemoryBackups(directory: string): SnapshotStatus[] {
  const projectRoot = checkedProjectRootOf(directory);
  const legacy = legacyCheckoutOf(checkoutOrNull(projectRoot, process.env) ?? '?', process.env);
  const projectId = getProjectIdentifier(projectRoot, process.env);
  return listSnapshotFiles(memoryOmcRootOf(projectRoot)).map((snapshot) => {
    const reason = snapshotFault(snapshot);
    const header = headerOf(snapshot.path);
    const checkout = checkoutOfSnapshot(snapshot.path, legacy);
    const otherProject = header !== null && header.projectId !== projectId;
    return reason === null ? { name: snapshot.name, checkout, otherProject, bad: false } : { name: snapshot.name, checkout, otherProject, bad: true, reason };
  });
}

export interface BackupStatusReport {
  switchOn: boolean;
  newest: string | null;
  /** True when the newest snapshot fails its verification. */
  newestBad: boolean;
  ageHours: number | null;
  intervalHours: number;
  /** True when there is no regular snapshot, the newest is older than two intervals, or it fails its verification. */
  stale: boolean;
}

export function memoryBackupStatus(directory: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): BackupStatusReport {
  const { intervalHours } = memoryBackupSettings(env);
  const projectRoot = checkedProjectRootOf(directory);
  const checkout = checkoutOrRefuse(projectRoot, env);
  const newest = newestRegularOf(memoryOmcRootOf(projectRoot), getProjectIdentifier(projectRoot, env), checkout, legacyCheckoutOf(checkout, env), digestOf(projectRoot));
  const ageHours = newest ? (now.getTime() - newest.time) / HOUR_MS : null;
  const newestBad = newest !== null && snapshotFault(newest) !== null;
  return {
    switchOn: backupSwitchOn(env),
    newest: newest?.name ?? null,
    newestBad,
    ageHours,
    intervalHours,
    stale: ageHours === null || ageHours > 2 * intervalHours || newestBad,
  };
}

/** A file of a snapshot: the area it belongs to and the path it restores to. */
interface Place {
  area: Area;
  target: string;
}

/** Where an archive path lands in the project and which area it belongs to, or null for a path outside the memory set. */
function placeOf(projectRoot: string, stateRoot: string, eventsRoot: string, path: string): Place | null {
  const areas = areasOf();
  if (path === EVENTS_DB_WAL) return { area: areas.find((area) => area.id === EVENTS_AREA_ID) as Area, target: `${eventsDbPath(eventsRoot)}-wal` };
  for (const area of areas) {
    const location = area.location(projectRoot, stateRoot, eventsRoot);
    if (area.single === true) {
      if (path === area.archive) return { area, target: location };
      continue;
    }
    if (!path.startsWith(area.archive)) continue;
    const relative = path.slice(area.archive.length);
    if (!isSafeArchivePath(relative) || (!area.recursive && relative.includes('/')) || !area.accepts(relative)) continue;
    return { area, target: join(location, relative) };
  }
  return null;
}

/** A snapshot's manifest: the areas it names, and `events` when the events database it holds is the project's (EVENTS_IN_MEMORY). */
interface Manifest {
  areas: Set<string>;
  /** The areas the snapshot holds as top-level files only (Area.withoutSwitch `flat`). */
  flat: Set<string>;
  events: string | undefined;
}

/** The manifest of a snapshot, or null for a legacy snapshot that has none. */
function manifestOf(files: BackupFile[]): Manifest | null {
  const file = files.find((entry) => entry.path === MANIFEST);
  if (file === undefined) return null;
  const value: unknown = JSON.parse(file.data.toString('utf8'));
  const areas = value !== null && typeof value === 'object' ? (value as { areas?: unknown }).areas : undefined;
  const flat = value !== null && typeof value === 'object' ? (value as { flat?: unknown }).flat ?? [] : [];
  const events = value !== null && typeof value === 'object' ? (value as { events?: unknown }).events : undefined;
  if (!Array.isArray(areas) || !areas.every((area): area is string => typeof area === 'string')) throw new Error('the manifest of the snapshot is unreadable');
  if (!Array.isArray(flat) || !flat.every((area): area is string => typeof area === 'string')) throw new Error('the manifest of the snapshot is unreadable');
  if (events !== undefined && events !== EVENTS_IN_MEMORY) throw new Error('the manifest of the snapshot is unreadable');
  return { areas: new Set(areas as string[]), flat: new Set(flat as string[]), events: events as string | undefined };
}

/**
 * Whether the events database of a snapshot is the project's, at the memory root. The manifest says so with `events`. A snapshot without the name (taken
 * before it, or with no manifest) holds the main worktree's database, which is the project's, or the database of its own checkout.
 */
function eventsOfProjectOf(manifest: Manifest | null, checkout: string): boolean {
  if (manifest !== null && manifest.events !== undefined) return true;
  return checkout === '.';
}

/**
 * The files an area holds on disk now, as restore targets. An area the snapshot holds flat lists its top-level markdown files only, so the skill
 * folders it never held are left as they are.
 */
function filesOnDisk(area: Area, projectRoot: string, stateRoot: string, eventsRoot: string, flat: boolean): string[] {
  const location = area.location(projectRoot, stateRoot, eventsRoot);
  if (area.single === true) return existsSync(location) ? [location] : [];
  const shape = shapeOf(area, flat);
  return listFiles(location, shape.recursive, shape.accepts).map((relative) => join(location, relative));
}

export interface RestoreResult {
  restored: number;
  removed: number;
  preRestore: string;
  /**
   * `all` restores the whole memory set. `shared` means some files of the snapshot were not restored: its events database and skills stay with another checkout, or with the project (the events database under OMC_MEMORY=1), so only the shared memory (project memory, notepad, wiki pages) was restored and this checkout's files were left as
   * they are. `wholeSet` restores them too.
   */
  scope: 'all' | 'shared';
  /** Snapshot files not restored, as `scope` says. */
  skipped: number;
  /** Of `skipped`, the files of the project's events database (and its log) left as they are, which its worktrees share (OMC_MEMORY=1). */
  projectEventsSkipped: number;
}

/**
 * Restores the memory set from a snapshot: first a pre-restore snapshot of the current state, then the files the snapshot holds are
 * written and the memory files it does not hold are removed. A snapshot taken in another checkout restores only the shared memory (see
 * `RestoreResult.scope`), unless `wholeSet` is given. The snapshot is verified before anything is written.
 */
export async function restoreMemoryBackup(options: {
  projectRoot: string;
  name: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Restore a snapshot taken in another project (its project identifier differs). */
  otherProject?: boolean;
  /** Restore the events database and the skills of the snapshot too, also from another checkout (a removed linked worktree included). */
  wholeSet?: boolean;
}): Promise<RestoreResult> {
  const projectRoot = checkedProjectRootOf(options.projectRoot);
  const checkout = checkoutOrRefuse(projectRoot, options.env ?? process.env);
  const memoryRoot = projectMemoryRootOf(projectRoot);
  const memoryFile = getMemoryPath(memoryRoot);
  // The snapshots are read from the memory's .omc; the events database goes back to the root it belongs to (eventsRoot, below).
  const memoryOmc = memoryOmcRootOf(projectRoot);
  const stateRoot = getOmcRoot(projectRoot);
  const match = SNAPSHOT_NAME.exec(options.name);
  if (!match) throw new Error(`not a snapshot name: ${options.name}`);
  const path = join(snapshotDir(memoryOmc), `${options.name}.ndjson`);
  if (!existsSync(path)) throw new Error(`no snapshot ${options.name}`);
  const parsed = parseBackup(readFileSync(path, 'utf8'));
  const here = getProjectIdentifier(projectRoot, options.env ?? process.env);
  if (parsed.header.projectId !== here && options.otherProject !== true) {
    throw new Error(`snapshot ${options.name} was taken in project ${parsed.header.projectId}, this project is ${here}; restore it with --other-project to take it over`);
  }

  const env = options.env ?? process.env;
  // A snapshot with a manifest holds the areas it names. One without it is a legacy snapshot, which holds the areas `legacy` says (see Area).
  const manifest = manifestOf(parsed.files);
  const files = parsed.files.filter((file) => file.path !== MANIFEST);
  const snapshotCheckout = parsed.header.checkout ?? legacyCheckoutOf(checkout, env);
  // Under OMC_MEMORY=1 the events database of the project is the one at the memory root, which every checkout writes. A snapshot that holds it goes back
  // there; any other snapshot's database goes back to the state root of this checkout, as it did before.
  const switchOn = memorySwitch('memory', env);
  const projectEvents = switchOn && eventsOfProjectOf(manifest, snapshotCheckout);
  const eventsRoot = projectEvents ? memoryOmc : stateRoot;
  const places = new Map<string, Place>();
  for (const file of files) {
    const place = placeOf(projectRoot, stateRoot, eventsRoot, file.path);
    if (place === null) throw new Error(`the snapshot holds a path outside the memory set: ${file.path}`);
    places.set(file.path, place);
  }
  // The skills belong to the checkout, so they come back only from the same checkout. The session summaries belong to the checkout too, except under
  // OMC_STATE_DIR, where every checkout of the project keeps one database (the project check above has passed). The shared memory always comes back.
  // A snapshot without a checkout field belongs to the main worktree under OMC_MEMORY=1 and to this checkout without the switch.
  const sameCheckout = snapshotCheckout === checkout;
  const checkoutEvents = options.wholeSet === true || Boolean(env.OMC_STATE_DIR) || sameCheckout;
  // The project's events database is restored only in the main worktree, which keeps it, from its own snapshot; elsewhere it takes wholeSet or
  // OMC_STATE_DIR, since a restore in a linked worktree would roll back the observations of the whole project. A checkout's own events database (a
  // snapshot that names none, taken in a linked worktree) goes back to that checkout only.
  const observations = !switchOn ? checkoutEvents
    : projectEvents ? options.wholeSet === true || Boolean(env.OMC_STATE_DIR) || (sameCheckout && eventsRoot === stateRoot)
    : sameCheckout;
  const gate = { skills: options.wholeSet === true || sameCheckout, events: checkoutEvents, observations };
  const gateOpen = (area: Area): boolean => (area.own === undefined ? true : gate[area.own]);
  const restorable = files.filter((file) => gateOpen((places.get(file.path) as Place).area));
  const targets = new Map<string, string>();
  for (const file of restorable) {
    const { area, target } = places.get(file.path) as Place;
    if (area.single !== true) assertNoLinkOnPath(area.location(projectRoot, stateRoot, eventsRoot), target);
    targets.set(file.path, target);
  }
  const inSnapshot = (area: Area): boolean => {
    if (manifest !== null) return manifest.areas.has(area.id);
    if (area.legacy === 'present') return files.some((file) => file.path.startsWith(area.archive));
    return area.legacy === 'always';
  };
  // A legacy snapshot holds its areas as a snapshot without the switch does (withoutSwitch).
  const flatOf = (area: Area): boolean => (manifest === null ? area.withoutSwitch === 'flat' : manifest.flat.has(area.id));

  // Checked before the pre-restore snapshot, which is itself a write: one blacklisted text refuses the whole restore.
  // log.md and index.md repeat page titles and a sweep does not clean them, so they are not checked: a snapshot taken after a sweep would
  // be refused for a text already removed. Observations in events.db are not checked when they are captured either, so events.db is not.
  if (memoryGuardEnabled()) {
    const generated = new Set([join(getWikiDir(projectRoot), 'log.md'), join(getWikiDir(projectRoot), 'index.md')]);
    for (const file of restorable) {
      const target = targets.get(file.path);
      if (file.path === 'observations/events.db' || (target !== undefined && generated.has(target))) continue;
      const text = file.data.toString('utf8');
      try {
        if (target === memoryFile) assertNoBlacklistedField(projectRoot, JSON.parse(text));
        else assertNotBlacklisted(projectRoot, [text]);
      } catch (error) {
        throw new Error(`${(error as Error).message} (snapshot file ${file.path})`);
      }
    }
  }

  return withProjectMemoryLock(memoryRoot, async () => {
    // Taken from the root this restore writes the events database to, so the pre-restore snapshot holds the database the restore replaces. The areas the
    // restore replaces are held too, also those the registry leaves out of a snapshot taken without OMC_MEMORY=1. A flat area is not held that way:
    // without the switch the pre-restore takes it flat as well, so it does not take the skill folders the restore leaves alone.
    const replaced = new Set(areasOf().filter((area) => inSnapshot(area) && gateOpen(area) && !flatOf(area)).map((area) => area.id));
    const preRestore = takeSnapshot({ projectRoot, env: options.env, now: options.now, prefix: 'pre-restore-' }, eventsRoot, replaced);
    const keep = new Set(restorable.map((file) => targets.get(file.path) as string));
    let removed = 0;
    for (const area of areasOf()) {
      if (!inSnapshot(area) || !gateOpen(area)) continue;
      for (const current of filesOnDisk(area, projectRoot, stateRoot, eventsRoot, flatOf(area))) {
        if (keep.has(current)) continue;
        unlinkSync(current);
        for (const sidecar of ['-wal', '-shm']) rmSync(`${current}${sidecar}`, { force: true });
        removed++;
      }
    }

    // The database goes before its log: restoring it removes the log of the database it replaces.
    const ordered = [...restorable].sort((a, b) => Number(a.path === EVENTS_DB_WAL) - Number(b.path === EVENTS_DB_WAL));
    for (const file of ordered) {
      const target = targets.get(file.path) as string;
      mkdirSync(dirname(target), { recursive: true });
      if (file.path === EVENTS_DB || file.path === EVENTS_DB_WAL) {
        if (file.path === EVENTS_DB) for (const sidecar of ['-wal', '-shm']) rmSync(`${target}${sidecar}`, { force: true });
        const staging = `${target}.restore-${randomUUID()}`;
        writeFileSync(staging, file.data, { mode: 0o600 });
        renameSync(staging, target);
        continue;
      }
      // The bytes are written as they are: a text decode would change a binary file.
      atomicWriteFileSync(target, file.data);
      chmodSync(target, file.mode);
    }
    const skipped = files.length - restorable.length;
    const projectEventsSkipped = projectEvents && !observations ? files.filter((file) => (places.get(file.path) as Place).area.id === EVENTS_AREA_ID).length : 0;
    return { restored: restorable.length, removed, preRestore: preRestore.name, scope: skipped > 0 ? 'shared' : 'all', skipped, projectEventsSkipped };
  });
}
