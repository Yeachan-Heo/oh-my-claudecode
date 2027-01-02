/**
 * Copies of one entry in the snapshots of the project and of the global library: what is listed, what is changed, and what is left alone.
 *
 * listCopies only reads. It lists the snapshots that hold the entry (page, stored versions, index and log lines and, under OMC_MEMORY=1, the
 * claims of the entry) as removable: the snapshots of the project for a project entry, the library snapshots for a global entry.
 * It lists as out of reach the places OMC does not reach (Claude Code notes, conversations, remote copies and commits), and
 * the snapshots that cannot be read: their content cannot be checked, so they may hold other data. Everything out of reach is
 * named, never read and never changed. purgeCopies changes only the removable snapshots, under the snapshot lock, each one
 * rewritten whole, and reports what it did when it stops.
 *
 * Links are never followed: a link in the snapshot folder or on a snapshot refuses the listing or the change.
 */

import { existsSync, lstatSync, readFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { type BackupFile, encodeBackup, type ParsedBackup, parseBackup } from '../backup/index.js';
import { parseClaim } from '../../hooks/wiki/claims.js';
import { HISTORY_DIR, historySlug } from '../../hooks/wiki/history.js';
import { noProjectOf, resolveMemoryLocation } from '../../lib/memory-location.js';
import { listSnapshotFilesIn, snapshotDir, snapshotRootOf, withSnapshotLock } from '../memory-bundle/backup.js';
import { libraryBackupDir } from '../memory-bundle/library-backup.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { withStateFileLockAtPathSync } from '../../../scripts/lib/state-lock.mjs';
import { entryIdOf, PurgeError, type PurgeScope, scrubLog } from './purge.js';

/** A snapshot that holds copies of the entry. purgeCopies removes only those copies and keeps the snapshot. */
export interface SnapshotCopy {
  /** The snapshot file. */
  path: string;
  /** The .omc folder that holds the project's snapshot folder; its snapshot lock is taken when the copy changes. Absent for a library snapshot, which has the library lock. */
  omcRoot?: string;
  /** The entry id (the page file name) whose copies are removed. */
  id: string;
  label: string;
}

export type OutOfReachKind = 'claude-note' | 'conversation' | 'remote' | 'published' | 'commit';

/**
 * A place that may hold the entry text, which OMC neither reads nor changes. A damaged snapshot is one that cannot be read: it
 * may hold other data, so the user decides whether to delete the file.
 */
export type OutOfReachCopy =
  | { kind: OutOfReachKind; label: string }
  | { kind: 'damaged-snapshot'; label: string; path: string; reason: string };

export interface CopyList {
  /** Copies purgeCopies can change. */
  removable: SnapshotCopy[];
  /** Places outside the reach of OMC; listed for the user only. */
  outOfReach: OutOfReachCopy[];
}

export interface PurgeCopiesResult {
  /** Copies changed by this run, in the order it ran them. */
  done: SnapshotCopy[];
  /** Copies not changed: the one that failed and those after it. Empty when the purge is complete. */
  remaining: SnapshotCopy[];
  /** Why the run stopped, when it did. */
  error?: string;
}

const WIKI_DIR = 'wiki';
const INDEX_PAGE = `${WIKI_DIR}/index.md`;
const LOG_PAGE = `${WIKI_DIR}/log.md`;

/** A claim record in a snapshot: a file of the wiki's claims folder. */
const CLAIM_RECORD = /^wiki\/claims\/[^/]+\.md$/;
/** The fields that name the entry of a claim: the ones purge.ts counts a claim to its entry by. */
const CLAIM_ENTRY_FIELDS = ['subject', 'from', 'to'] as const;

const OUT_OF_REACH: readonly OutOfReachCopy[] = [
  { kind: 'claude-note', label: 'Claude Code notes: not read or changed by OMC; they may repeat the entry' },
  { kind: 'conversation', label: 'saved conversations and session records: not read or changed by OMC' },
  { kind: 'remote', label: 'remote copies, sync repositories and copies on other machines: not reached by OMC' },
  { kind: 'published', label: 'copies published to Obsidian, Notion and gbrain: not reached by OMC' },
  { kind: 'commit', label: 'commits in the git history of the project: not rewritten by OMC' },
];

/**
 * Lists the copies of an entry. Reads only: nothing is changed, and no link is followed. A project entry has the snapshots of its project as
 * removable copies; a global entry has the library snapshots. A library has no commit.
 */
export function listCopies(project: string, id: string, scope: PurgeScope = 'project'): CopyList {
  const entry = entryIdOf(id);
  // The home directory is in no project and would be refused below; a library entry there still has its snapshots to read.
  if (scope === 'global' && noProjectOf(project)?.kind === 'home') return libraryCopies(entry);
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new PurgeError(location.reason);
  if (scope === 'global') return libraryCopies(entry);
  const omcRoot = snapshotRootOf(location.projectRoot);
  const outOfReach: OutOfReachCopy[] = OUT_OF_REACH.map((copy) => ({ ...copy }));
  const removable = snapshotsHolding(snapshotDir(omcRoot), entry, outOfReach).map((path) => ({ path, omcRoot, id: entry, label: basename(path) }));
  return { removable, outOfReach };
}

/** Changes the removable copies of a list, one at a time, under the snapshot lock. Stops at the first failure and reports it. */
export function purgeCopies(list: CopyList): PurgeCopiesResult {
  const done: SnapshotCopy[] = [];
  for (const [index, copy] of list.removable.entries()) {
    try {
      if (underSnapshotLock(copy, () => purgeCopy(copy))) done.push(copy);
    } catch (error) {
      return { done, remaining: list.removable.slice(index), error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { done, remaining: [] };
}

/** The copies of a library entry: the library snapshots that hold it are removable, and the places outside OMC that may hold it are listed. */
function libraryCopies(id: string): CopyList {
  const outOfReach: OutOfReachCopy[] = OUT_OF_REACH.filter((copy) => copy.kind !== 'commit').map((copy) => ({ ...copy }));
  const removable = snapshotsHolding(libraryBackupDir(), id, outOfReach).map((path) => ({ path, id, label: basename(path) }));
  return { removable, outOfReach };
}

/**
 * The snapshots of a snapshot folder that hold the entry, newest first. An unreadable snapshot is listed out of reach, and a link
 * in the folder or on a snapshot refuses the listing.
 */
function snapshotsHolding(dir: string, id: string, outOfReach: OutOfReachCopy[]): string[] {
  if (!existsSync(dir)) return [];
  refuseLink(dir);
  const holding: string[] = [];
  for (const snapshot of listSnapshotFilesIn(dir)) {
    refuseLink(snapshot.path);
    let parsed: ParsedBackup;
    try {
      parsed = parseBackup(readFileSync(snapshot.path, 'utf8'));
    } catch (error) {
      outOfReach.push(damagedCopyOf(snapshot.path, error));
      continue;
    }
    if (withoutEntry(parsed.files, id) !== null) holding.push(snapshot.path);
  }
  return holding;
}

/**
 * Runs a change under the lock of the snapshot folder that holds the copy. The library lock is the one library-backup.ts takes for its
 * snapshots and restores, so a purge and a library snapshot never run together.
 */
function underSnapshotLock<T>(copy: SnapshotCopy, change: () => T): T {
  if (copy.omcRoot !== undefined) return withSnapshotLock(copy.omcRoot, change);
  const lock = withStateFileLockAtPathSync(join(dirname(libraryBackupDir()), 'library.lock'), change);
  if (!lock.acquired) throw new PurgeError('the library lock could not be taken; another library backup is running');
  return lock.value as T;
}

function refuseLink(path: string): void {
  if (lstatSync(path).isSymbolicLink()) throw new PurgeError(`refusing to follow a link: ${path}`);
}

function damagedCopyOf(path: string, error: unknown): OutOfReachCopy {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    kind: 'damaged-snapshot',
    label: `damaged snapshot ${path}: ${reason}. It may hold other data, so OMC leaves it; delete the file yourself if you want it gone.`,
    path,
    reason,
  };
}

/** Changes one copy. True when it changed something. A snapshot that can no longer be read is refused and left as it is. */
function purgeCopy(copy: SnapshotCopy): boolean {
  if (!existsSync(copy.path)) return false;
  refuseLink(copy.path);
  let parsed: ParsedBackup;
  try {
    parsed = parseBackup(readFileSync(copy.path, 'utf8'));
  } catch {
    throw new PurgeError(`the snapshot cannot be read now, so it is left as it is: ${copy.path}`);
  }
  const files = withoutEntry(parsed.files, copy.id);
  if (files === null) return false;
  // Replaced through a synced temporary file and a rename: a stop leaves the old snapshot or the new one, never a part of either.
  atomicWriteFileSync(copy.path, encodeBackup(parsed.header, files).text);
  return true;
}

/**
 * Whether the snapshots hold the claims of an entry, and the copies of the claims are removed with its page: under OMC_MEMORY=1, where a snapshot
 * takes the wiki claims. Without the switch the claims are left as they are, as they were before.
 */
export function removesClaimsFromCopies(): boolean {
  return memorySwitch('memory', process.env);
}

/** True when a snapshot file is a claim whose record names the entry in a subject, from or to field. An unreadable record names none. */
function claimOfEntry(file: BackupFile, id: string): boolean {
  if (!CLAIM_RECORD.test(file.path)) return false;
  const claim = parseClaim(file.data.toString('utf8'));
  return claim !== null && CLAIM_ENTRY_FIELDS.some((field) => claim.frontmatter[field] === id);
}

/**
 * The files of a snapshot without the copies of the entry: its page, its stored versions, its lines in the wiki index and log and, when
 * removesClaimsFromCopies, its claims. Null when the snapshot holds none of them.
 */
function withoutEntry(files: BackupFile[], id: string): BackupFile[] | null {
  const historyPrefix = `${WIKI_DIR}/${HISTORY_DIR}/${historySlug(id)}/`;
  const claims = removesClaimsFromCopies();
  let changed = false;
  const kept: BackupFile[] = [];
  for (const file of files) {
    if (file.path === `${WIKI_DIR}/${id}` || file.path.startsWith(historyPrefix)) {
      changed = true;
      continue;
    }
    if (claims && claimOfEntry(file, id)) {
      changed = true;
      continue;
    }
    if (file.path === INDEX_PAGE || file.path === LOG_PAGE) {
      const text = file.data.toString('utf8');
      const next = file.path === INDEX_PAGE ? withoutIndexLines(text, id) : scrubLog(text, id);
      if (next !== text) {
        changed = true;
        kept.push({ ...file, data: Buffer.from(next, 'utf8') });
        continue;
      }
    }
    kept.push(file);
  }
  return changed ? kept : null;
}

function withoutIndexLines(text: string, id: string): string {
  return text
    .split('\n')
    .filter((line) => !line.includes(`](${id})`))
    .join('\n');
}
