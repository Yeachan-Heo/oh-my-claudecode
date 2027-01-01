/**
 * Memory snapshots: the memory set of a project (project memory, notepad, wiki pages, project skills and the events database) written
 * as a backup archive (features/backup) under `<memory .omc>/backups/memory/` (memoryOmcRootOf). Snapshots are kept per count, listed with their
 * verification, restored with a pre-restore snapshot first, and their age decides when a session start takes a new one.
 * Every entry point takes a directory inside the project and works on the root of its working tree. A snapshot records the checkout it was
 * taken in by identity (checkoutIdentity), never by path, so a moved or cloned project keeps its checkout.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { type AtomicBatchWrite, atomicWriteBatchSync, atomicWriteFileSync } from '../../lib/atomic-write.js';
import { type BackupFile, encodeBackup, parseBackup } from '../backup/index.js';
import { assertNoBlacklistedField, assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { memoryGuardEnabled } from '../../lib/memory-guard/config.js';
import { getNotepadPath } from '../../hooks/notepad/index.js';
import { getMemoryPath, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import { HISTORY_DIR } from '../../hooks/wiki/history.js';
import { getWikiDir } from '../../hooks/wiki/storage.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { checkoutIdentity, resolveMemoryLocation } from '../../lib/memory-location.js';
import { getOmcRoot, getProjectIdentifier, getWorktreeRoot, OmcPaths, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { gitCommonDirOf } from '../../../scripts/lib/memory-project.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { eventsDbPath, vacuumEventsInto } from '../../../scripts/lib/observation-store.mjs';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { withStateFileLockAtPathSync } from '../../../scripts/lib/state-lock.mjs';
import { memoryOmcRootOf, projectMemoryRootOf, skillsDirOf } from './collect.js';

const DEFAULT_RETAIN = 7;
const DEFAULT_INTERVAL_HOURS = 24;
const HOUR_MS = 3_600_000;
const SNAPSHOT_NAME = /^(pre-restore-)?(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/;
/** A restore batch takes files up to this many bytes in total; a larger file is written on its own. */
const CHUNK_BYTES = 512 * 1024;
const CHUNK_WRITES = 60;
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
  const dir = snapshotDir(omcRoot);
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
  throw new Error(`the checkout of ${projectRoot} cannot be told apart: git cannot read its repository; nothing was written or removed`);
}

/**
 * The checkout a snapshot without the checkout field belongs to. Under OMC_MEMORY=1 the snapshots of every checkout of a project share one folder,
 * and the main worktree wrote them before the field existed. Without the switch each checkout keeps its own folder, so the snapshot is this checkout's.
 */
function legacyCheckoutOf(checkout: string, env: NodeJS.ProcessEnv): string {
  return memorySwitch('memory', env) ? '.' : checkout;
}

/**
 * The checkout a snapshot was taken in, from its header: `legacy` when the header has none (see legacyCheckoutOf), `?` when the header cannot
 * be read.
 */
function checkoutOfSnapshot(path: string, legacy: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEADER_READ_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const header = JSON.parse(buffer.subarray(0, bytes).toString('utf8').split('\n', 1)[0]) as { checkout?: unknown };
    return typeof header.checkout === 'string' ? header.checkout : legacy;
  } catch {
    return '?';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A checkout identity as checkoutIdentity names it: an optional prefix (the checkout's path from the project root), then `.` or `worktrees/<name>`. */
const CHECKOUT_IDENTITY = /^(?:(.+):)?(\.|worktrees\/[^/]+)$/;

/**
 * Whether a checkout still exists, judged from its identity under the project root `memoryRoot`. A prefix names the checkout's directory
 * under that root, so `a:worktrees/x` is the linked worktree of the repository at `a`: when that directory is gone, so is the checkout.
 * The main worktree of a checkout exists while its directory does, and a linked worktree while git keeps its metadata under the common
 * directory. When git cannot say where that directory is, every checkout is taken to exist: nothing is removed on the strength of a
 * failed git call.
 */
function checkoutExists(checkout: string, memoryRoot: string): boolean {
  if (checkout === '.') return true;
  const match = CHECKOUT_IDENTITY.exec(checkout);
  const prefix = match?.[1];
  const root = prefix === undefined ? memoryRoot : join(memoryRoot, prefix);
  if (prefix !== undefined && !existsSync(root)) return false;
  const commonDir = gitCommonDirOf(root);
  if (commonDir === null) return true;
  return match !== null && (match[2] === '.' || existsSync(join(commonDir, match[2])));
}

/**
 * The root that checkout identities of a project are named from (checkoutIdentity): the project root of its memory location. Null when that
 * location is refused, so no checkout can be judged to be gone.
 */
function identityRootOf(projectRoot: string): string | null {
  const location = resolveMemoryLocation(projectRoot, process.env);
  return location.ok ? location.projectRoot : null;
}

/** The newest regular snapshot taken in `checkout`, or null. */
function newestRegularOf(omcRoot: string, checkout: string, legacy: string): SnapshotFile | null {
  return listSnapshotFiles(omcRoot).find((snapshot) => !snapshot.preRestore && checkoutOfSnapshot(snapshot.path, legacy) === checkout) ?? null;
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
 * The files of the memory set as they are now, by their archive path. Reads the events database through VACUUM INTO. A refused memory
 * location throws with its reason before anything is read.
 */
export function collectMemorySet(directory: string): BackupFile[] {
  const projectRoot = projectRootOf(directory);
  const omcRoot = getOmcRoot(projectRoot);
  const files: BackupFile[] = [];
  const add = (path: string, file: string) => {
    if (!existsSync(file)) return;
    files.push({ path, mode: statSync(file).mode & 0o777, data: readFileSync(file) });
  };
  add('project-memory.json', getMemoryPath(projectMemoryRootOf(projectRoot)));
  add('notepad.md', getNotepadPath(projectRoot));
  for (const name of markdownNames(getWikiDir(projectRoot))) add(`wiki/${name}`, join(getWikiDir(projectRoot), name));
  for (const name of historyNames(getWikiDir(projectRoot))) add(`wiki/${name}`, join(getWikiDir(projectRoot), name));
  for (const name of markdownNames(skillsDirOf(projectRoot))) add(`skills/${name}`, join(skillsDirOf(projectRoot), name));

  const db = eventsDbPath(omcRoot);
  if (existsSync(db)) files.push(...eventsDbFiles(db));
  return files;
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

function markdownNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.md') && statSync(join(dir, name)).isFile()).sort();
}

/** The history files of the wiki pages, as wiki-relative paths `.history/<slug>/<file>`. A link is not followed. */
function historyNames(wikiDir: string): string[] {
  const root = join(wikiDir, HISTORY_DIR);
  if (!existsSync(root)) return [];
  const names: string[] = [];
  for (const slug of readdirSync(root).sort()) {
    const dir = join(root, slug);
    if (!lstatSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir).sort()) {
      if (lstatSync(join(dir, name)).isFile()) names.push(`${HISTORY_DIR}/${slug}/${name}`);
    }
  }
  return names;
}

/**
 * Keeps the newest `retain` snapshots of each kind for each checkout that exists, so a checkout that takes snapshots often cannot remove the
 * only snapshot another checkout has. A checkout that is gone (a removed linked worktree) keeps only its newest snapshot. Removes the rest.
 * `memoryRoot` is the root of the checkout identities (identityRootOf); when it is unknown nothing is removed.
 */
function pruneSnapshots(omcRoot: string, retain: number, legacy: string, memoryRoot: string | null): void {
  if (memoryRoot === null) return;
  const snapshots = listSnapshotFiles(omcRoot); // newest first
  const exists = new Map<string, boolean>();
  const existing = (checkout: string): boolean => {
    let known = exists.get(checkout);
    if (known === undefined) {
      known = checkoutExists(checkout, memoryRoot);
      exists.set(checkout, known);
    }
    return known;
  };
  for (const preRestore of [false, true]) {
    const seen = new Map<string, number>();
    for (const snapshot of snapshots) {
      if (snapshot.preRestore !== preRestore) continue;
      const checkout = checkoutOfSnapshot(snapshot.path, legacy);
      const before = seen.get(checkout) ?? 0;
      seen.set(checkout, before + 1);
      if (before >= (existing(checkout) ? retain : 1)) unlinkSync(snapshot.path);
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

function writeSnapshot(projectRoot: string, options: RunBackupOptions, env: NodeJS.ProcessEnv, now: Date, checkout: string): RunBackupResult {
  const { retain } = memoryBackupSettings(env);
  const omcRoot = memoryOmcRootOf(projectRoot);
  const dir = snapshotDir(omcRoot);
  mkdirSync(dir, { recursive: true });
  const name = `${options.prefix ?? ''}${snapshotName(now)}`;
  const path = join(dir, `${name}.ndjson`);
  if (existsSync(path)) throw new Error(`snapshot ${name} already exists`);
  const files = collectMemorySet(projectRoot);
  const encoded = encodeBackup({
    createdAt: now.toISOString(),
    omcVersion: getRuntimePackageVersion(),
    projectId: getProjectIdentifier(projectRoot, env),
    checkout,
  }, files);
  // Written under a temporary name and renamed, so a snapshot that is listed is always whole.
  const temp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(temp, encoded.text, { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
  pruneSnapshots(omcRoot, retain, legacyCheckoutOf(checkout, env), identityRootOf(projectRoot));
  return { name, path, records: encoded.records, files: files.length };
}

/** Writes a snapshot of the memory set and applies the retention. The snapshot name is the time, so it must be new. */
export function runMemoryBackup(options: RunBackupOptions): RunBackupResult {
  const projectRoot = checkedProjectRootOf(options.projectRoot);
  const env = options.env ?? process.env;
  // Checked before the lock, so a refused checkout writes nothing, not even the lock file.
  const checkout = checkoutOrRefuse(projectRoot, env);
  return withSnapshotLock(memoryOmcRootOf(projectRoot), () => writeSnapshot(projectRoot, options, env, options.now ?? new Date(), checkout));
}

/**
 * Writes a snapshot only when the newest regular one is at least one interval old. The check runs under the snapshot lock, so sessions
 * that start together take one snapshot between them. Returns null when no snapshot was due.
 */
export function runMemoryBackupIfDue(options: RunBackupOptions): RunBackupResult | null {
  const projectRoot = checkedProjectRootOf(options.projectRoot);
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const omcRoot = memoryOmcRootOf(projectRoot);
  const checkout = checkoutOrRefuse(projectRoot, env);
  return withSnapshotLock(omcRoot, () => {
    const newest = newestRegularOf(omcRoot, checkout, legacyCheckoutOf(checkout, env));
    if (newest && now.getTime() - newest.time < memoryBackupSettings(env).intervalHours * HOUR_MS) return null;
    return writeSnapshot(projectRoot, options, env, now, checkout);
  });
}

export interface SnapshotStatus {
  name: string;
  /** The checkout the snapshot was taken in, as checkoutIdentity names it. */
  checkout: string;
  bad: boolean;
  reason?: string;
}

/** Why a snapshot fails its verification, or null when it passes. */
function snapshotFault(snapshot: SnapshotFile): string | null {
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

/** Every snapshot of the project, newest first, with its checkout and whether its verification passes. */
export function listMemoryBackups(directory: string): SnapshotStatus[] {
  const projectRoot = checkedProjectRootOf(directory);
  const legacy = legacyCheckoutOf(checkoutOrRefuse(projectRoot, process.env), process.env);
  return listSnapshotFiles(memoryOmcRootOf(projectRoot)).map((snapshot) => {
    const reason = snapshotFault(snapshot);
    const checkout = checkoutOfSnapshot(snapshot.path, legacy);
    return reason === null ? { name: snapshot.name, checkout, bad: false } : { name: snapshot.name, checkout, bad: true, reason };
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
  const newest = newestRegularOf(memoryOmcRootOf(projectRoot), checkout, legacyCheckoutOf(checkout, env));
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

/** Where an archive path lands in the project, or null for a path outside the memory set. */
function targetOf(projectRoot: string, stateRoot: string, path: string): string | null {
  if (path === 'project-memory.json') return getMemoryPath(projectMemoryRootOf(projectRoot));
  if (path === 'notepad.md') return getNotepadPath(projectRoot);
  if (path === EVENTS_DB) return eventsDbPath(stateRoot);
  if (path === EVENTS_DB_WAL) return `${eventsDbPath(stateRoot)}-wal`;
  const wiki = /^wiki\/([^/]+\.md)$/.exec(path);
  if (wiki) return join(getWikiDir(projectRoot), wiki[1]);
  const history = /^wiki\/\.history\/([^/]+)\/([^/]+)$/.exec(path);
  if (history && ![history[1], history[2]].some((part) => part === '.' || part === '..')) return join(getWikiDir(projectRoot), HISTORY_DIR, history[1], history[2]);
  const skill = /^skills\/([^/]+\.md)$/.exec(path);
  if (skill) return join(skillsDirOf(projectRoot), skill[1]);
  return null;
}

/** The events database files of a snapshot: the database and its write-ahead log. */
function isEventsPath(path: string): boolean {
  return path === EVENTS_DB || path === EVENTS_DB_WAL;
}

/** A skill file of a snapshot. */
function isSkillPath(path: string): boolean {
  return /^skills\/[^/]+\.md$/.test(path);
}

/**
 * The files of the memory set on disk now, as restore targets. The shared memory (project memory, notepad, wiki pages) is always listed; the wiki
 * history only when `own.history` says the snapshot holds it, and the events database and the skills only when `own` says the restore brings
 * them back, so the others are left as they are.
 */
function currentTargets(projectRoot: string, stateRoot: string, own: { events: boolean; skills: boolean; history: boolean }): string[] {
  const wikiDir = getWikiDir(projectRoot);
  const wiki = markdownNames(wikiDir).map((name) => join(wikiDir, name));
  const history = own.history ? historyNames(wikiDir).map((name) => join(wikiDir, name)) : [];
  const shared = [getMemoryPath(projectMemoryRootOf(projectRoot)), getNotepadPath(projectRoot), ...wiki, ...history];
  const events = own.events ? [eventsDbPath(stateRoot)] : [];
  const skills = own.skills ? markdownNames(skillsDirOf(projectRoot)).map((name) => join(skillsDirOf(projectRoot), name)) : [];
  return [...shared, ...events, ...skills].filter((file) => existsSync(file));
}

function batches(writes: AtomicBatchWrite[]): AtomicBatchWrite[][] {
  const out: AtomicBatchWrite[][] = [];
  let current: AtomicBatchWrite[] = [];
  let bytes = 0;
  for (const write of writes) {
    const size = Buffer.byteLength(write.content);
    if (current.length > 0 && (current.length >= CHUNK_WRITES || bytes + size > CHUNK_BYTES)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(write);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export interface RestoreResult {
  restored: number;
  removed: number;
  preRestore: string;
  /**
   * `all` restores the whole memory set. `shared` means some files of the snapshot were not restored: its events database and skills belong
   * to another checkout, so only the shared memory (project memory, notepad, wiki pages) was restored and this checkout's files were left as
   * they are. `wholeSet` restores them too.
   */
  scope: 'all' | 'shared';
  /** Snapshot files not restored, as `scope` says. */
  skipped: number;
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
  // The snapshots are read from the memory's .omc; the events database is restored into the state root, where its writers keep it.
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

  const targets = new Map<string, string>();
  for (const file of parsed.files) {
    const target = targetOf(projectRoot, stateRoot, file.path);
    if (target === null) throw new Error(`the snapshot holds a path outside the memory set: ${file.path}`);
    targets.set(file.path, target);
  }
  // The skills belong to the checkout, so they come back only from the same checkout. The events database belongs to the checkout too, except
  // under OMC_STATE_DIR, where every checkout of the project keeps one database (the project check above has passed). The shared memory always
  // comes back. A snapshot without a checkout field belongs to the main worktree under OMC_MEMORY=1 and to this checkout without the switch.
  const env = options.env ?? process.env;
  const sameCheckout = (parsed.header.checkout ?? legacyCheckoutOf(checkout, env)) === checkout;
  const restoreSkills = options.wholeSet === true || sameCheckout;
  const restoreEvents = options.wholeSet === true || Boolean(env.OMC_STATE_DIR) || sameCheckout;
  // A snapshot taken before the wiki history was kept has no history files: restoring it leaves the history on disk as it is.
  const restoreHistory = parsed.files.some((file) => file.path.startsWith(`wiki/${HISTORY_DIR}/`));
  const restorable = parsed.files.filter((file) => {
    if (isEventsPath(file.path)) return restoreEvents;
    if (isSkillPath(file.path)) return restoreSkills;
    return true;
  });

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
    const preRestore = runMemoryBackup({ projectRoot, env: options.env, now: options.now, prefix: 'pre-restore-' });
    const keep = new Set(restorable.map((file) => targets.get(file.path) as string));
    let removed = 0;
    for (const current of currentTargets(projectRoot, stateRoot, { events: restoreEvents, skills: restoreSkills, history: restoreHistory })) {
      if (keep.has(current)) continue;
      unlinkSync(current);
      for (const sidecar of ['-wal', '-shm']) rmSync(`${current}${sidecar}`, { force: true });
      removed++;
    }

    const writes: AtomicBatchWrite[] = [];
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
      if (file.data.length > CHUNK_BYTES) {
        atomicWriteFileSync(target, file.data);
        chmodSync(target, file.mode);
        continue;
      }
      writes.push({ path: target, content: file.data.toString('utf8'), mode: file.mode });
    }
    for (const chunk of batches(writes)) atomicWriteBatchSync(chunk);
    const skipped = parsed.files.length - restorable.length;
    return { restored: restorable.length, removed, preRestore: preRestore.name, scope: skipped > 0 ? 'shared' : 'all', skipped };
  });
}
