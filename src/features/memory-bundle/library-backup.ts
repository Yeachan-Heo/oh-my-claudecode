/**
 * Snapshots of the global library: its pages and their history, written as backup archives (features/backup) in `backups/library` beside the
 * library folder (global-memory/backups/library). The library belongs to the computer, not to a project, so it has snapshots of its own, kept
 * by the same retention as the project snapshots, and restored with `omc memory restore <snapshot> --library`. Whether `omc memory backup run`
 * takes one is the registry's answer for the library (isBackedUp).
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { HISTORY_DIR } from '../../hooks/wiki/history.js';
import { globalWikiDir } from '../../hooks/wiki/memory-index.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { type BackupFile, encodeBackup, isSafeArchivePath, parseBackup } from '../backup/index.js';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { withStateFileLockAtPathSync } from '../../../scripts/lib/state-lock.mjs';
import {
  ALL,
  assertNoLinkOnPath,
  folderFiles,
  isBackedUp,
  listFiles,
  listSnapshotFilesIn,
  MARKDOWN,
  memoryBackupSettings,
  snapshotFault,
  snapshotName,
  snapshotTime,
} from './backup.js';

/** The registry entry of the library. */
const STORE = 'global-library';
/** The project identifier a library snapshot's header records: the library belongs to no project. */
const LIBRARY_PROJECT_ID = 'global-library';
const HOUR_MS = 3_600_000;
/** The generated index pages of the library. They repeat page titles, so a restore does not check them against the blacklist (as the project restore does not). */
const GENERATED = new Set(['wiki/log.md', 'wiki/index.md']);

export interface LibraryBackupOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface LibraryBackupResult {
  name: string;
  path: string;
  records: number;
  files: number;
}

export interface LibrarySnapshotStatus {
  name: string;
  bad: boolean;
  reason?: string;
}

export interface LibraryRestoreResult {
  restored: number;
  removed: number;
  preRestore: string;
}

/** The folder of the library snapshots: `backups/library` beside the library folder. */
export function libraryBackupDir(): string {
  return join(dirname(globalWikiDir()), 'backups', 'library');
}

/** Whether the registry takes the library in a snapshot, so `omc memory backup run` writes one. */
export function libraryBackedUp(): boolean {
  return isBackedUp(STORE);
}

/** The library's files as snapshot paths: its pages and their history, under `wiki/` as the wiki of a project is. */
function libraryFiles(wikiDir: string): BackupFile[] {
  return [
    ...folderFiles(wikiDir, 'wiki/', false, MARKDOWN),
    ...folderFiles(join(wikiDir, HISTORY_DIR), `wiki/${HISTORY_DIR}/`, true, ALL),
  ];
}

/** The place of an archive path in the library, or null for a path outside it. */
function libraryTargetOf(wikiDir: string, path: string): string | null {
  if (!isSafeArchivePath(path)) return null;
  const page = /^wiki\/([^/]+\.md)$/.exec(path);
  if (page) return join(wikiDir, page[1]);
  const history = /^wiki\/\.history\/([^/]+)\/([^/]+)$/.exec(path);
  return history ? join(wikiDir, HISTORY_DIR, history[1], history[2]) : null;
}

/** One library snapshot or restore at a time. The lock lives beside the snapshot folder, not inside it. */
function withLibraryLock<T>(fn: () => T): T {
  const lockPath = join(dirname(libraryBackupDir()), 'library.lock');
  mkdirSync(dirname(lockPath), { recursive: true });
  const lock = withStateFileLockAtPathSync(lockPath, fn);
  if (!lock.acquired) throw new Error('the library lock could not be taken; another library backup is running');
  return lock.value as T;
}

/** Keeps the newest `retain` snapshots of each kind, regular and pre-restore, and removes the rest. */
function pruneLibrary(dir: string, retain: number): void {
  for (const preRestore of [false, true]) {
    for (const snapshot of listSnapshotFilesIn(dir).filter((entry) => entry.preRestore === preRestore).slice(retain)) unlinkSync(snapshot.path);
  }
}

/** Writes the library as a snapshot: a temporary file renamed into place, so an interrupted run leaves no listed snapshot behind. */
function writeLibrarySnapshot(options: LibraryBackupOptions, prefix: 'pre-restore-' | ''): LibraryBackupResult {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const { retain } = memoryBackupSettings(env);
  const dir = libraryBackupDir();
  mkdirSync(dir, { recursive: true });
  const name = `${prefix}${snapshotName(now)}`;
  const path = join(dir, `${name}.ndjson`);
  if (existsSync(path)) throw new Error(`snapshot ${name} already exists`);
  const files = libraryFiles(globalWikiDir());
  const encoded = encodeBackup({ createdAt: now.toISOString(), omcVersion: getRuntimePackageVersion(), projectId: LIBRARY_PROJECT_ID }, files);
  const temp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(temp, encoded.text, { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
  pruneLibrary(dir, retain);
  return { name, path, records: encoded.records, files: files.length };
}

/** Writes a snapshot of the library now and applies the retention. */
export function runLibraryBackup(options: LibraryBackupOptions = {}): LibraryBackupResult {
  return withLibraryLock(() => writeLibrarySnapshot(options, ''));
}

/** Writes a library snapshot only when the newest regular one is at least one interval old. Returns null when none was due. */
export function runLibraryBackupIfDue(options: LibraryBackupOptions = {}): LibraryBackupResult | null {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  return withLibraryLock(() => {
    const newest = listSnapshotFilesIn(libraryBackupDir()).find((snapshot) => !snapshot.preRestore);
    if (newest && now.getTime() - newest.time < memoryBackupSettings(env).intervalHours * HOUR_MS) return null;
    return writeLibrarySnapshot({ env, now }, '');
  });
}

/** The library snapshots, newest first, with whether their verification passes. */
export function listLibraryBackups(): LibrarySnapshotStatus[] {
  return listSnapshotFilesIn(libraryBackupDir()).map((snapshot) => {
    const reason = snapshotFault(snapshot);
    return reason === null ? { name: snapshot.name, bad: false } : { name: snapshot.name, bad: true, reason };
  });
}

/**
 * Restores the library from one of its snapshots: a pre-restore snapshot first, then the pages and history the snapshot holds are written and
 * the pages it does not hold are removed. The snapshot is checked against the blacklist before anything is written.
 */
export function restoreLibraryBackup(options: LibraryBackupOptions & { name: string }): LibraryRestoreResult {
  if (snapshotTime(options.name) === null) throw new Error(`not a snapshot name: ${options.name}`);
  const path = join(libraryBackupDir(), `${options.name}.ndjson`);
  if (!existsSync(path)) throw new Error(`no library snapshot ${options.name}`);
  const wikiDir = globalWikiDir();
  const parsed = parseBackup(readFileSync(path, 'utf8'));
  const pages = parsed.files.map((file) => {
    const target = libraryTargetOf(wikiDir, file.path);
    if (target === null) throw new Error(`the library snapshot holds a path outside the library: ${file.path}`);
    assertNoLinkOnPath(wikiDir, target);
    return { file, target };
  });
  try {
    assertNotBlacklistedInWiki({ wikiDir, project: null }, pages.filter(({ file }) => !GENERATED.has(file.path)).map(({ file }) => file.data.toString('utf8')));
  } catch (error) {
    throw new Error(`${(error as Error).message} (library snapshot ${options.name})`);
  }

  return withLibraryLock(() => {
    const preRestore = writeLibrarySnapshot({ env: options.env, now: options.now }, 'pre-restore-');
    const keep = new Set(pages.map(({ target }) => target));
    const current = [
      ...listFiles(wikiDir, false, MARKDOWN).map((relative) => join(wikiDir, relative)),
      ...listFiles(join(wikiDir, HISTORY_DIR), true, ALL).map((relative) => join(wikiDir, HISTORY_DIR, relative)),
    ];
    let removed = 0;
    for (const file of current) {
      if (keep.has(file)) continue;
      unlinkSync(file);
      removed++;
    }
    for (const { file, target } of pages) {
      mkdirSync(dirname(target), { recursive: true });
      atomicWriteFileSync(target, file.data);
      chmodSync(target, file.mode);
    }
    return { restored: pages.length, removed, preRestore: preRestore.name };
  });
}
