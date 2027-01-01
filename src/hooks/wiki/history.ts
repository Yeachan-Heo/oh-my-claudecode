/**
 * Wiki history files (OMC_WIKI_HISTORY=1, or OMC_MEMORY=1; see scripts/lib/memory-switch.cjs).
 *
 * Layout under the wiki directory:
 *   .history/<slug>/<revision>.md   raw bytes of a version that a later write replaced
 *   .history/<slug>/index.jsonl     one row per stored version, oldest first
 *
 * A row holds the revision, the time that revision was recorded, the time the next
 * write replaced it, the operation and request id of that replacing write, and the
 * sha256 of the stored bytes. Beyond HISTORY_RETENTION files, the oldest rows fold into
 * one marker row with no file; reads inside its range report the retention window.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';

export const HISTORY_DIR = '.history';
const INDEX_FILE = 'index.jsonl';
/** Snapshot files kept per page. Older ones fold into one marker row. */
export const HISTORY_RETENTION = 50;

/** True when wiki history is on: OMC_WIKI_HISTORY=1, or OMC_MEMORY=1 while OMC_WIKI_HISTORY is unset. */
export function historyEnabled(): boolean {
  return memorySwitch('history', process.env);
}

export interface HistoryRow {
  revision: number;
  /** When this revision was recorded (its write time) */
  recordedAt: string;
  /** When the next write replaced this revision */
  supersededAt: string;
  /** Operation of the write that replaced this revision */
  op?: string;
  /** Request id of the write that replaced this revision, when given */
  requestId?: string;
  /** sha256 of the stored bytes; absent on a marker row */
  sha256?: string;
  /** Set on the row a merge wrote when it archived the page: the versions of that page end at this row. An undo of that merge clears it. */
  archived?: true;
  /** Set on a marker row: revisions from..to were folded out of the history */
  merged?: { from: number; to: number };
  /** Set on a marker row: the revisions of the archive rows it folded that no undo has cleared */
  archivedRevisions?: number[];
}

export interface HistorySnapshot {
  revision: number;
  recordedAt: string;
  supersededAt: string;
  op: string;
  requestId?: string;
  /** Set when the replaced version is the last one of a page that a merge archived */
  archived?: boolean;
  /** Exact bytes of the replaced file */
  bytes: Uint8Array;
}

/** Directory name of a page's history. The legacy empty-title name ".md" is kept as is. */
/** True when a page filename has a path part (a separator or ".."), which would leave the history directory. */
export function unsafePageFilename(filename: string): boolean {
  return /[\\/]|\.\./.test(filename);
}

export function historySlug(filename: string): string {
  if (unsafePageFilename(filename)) throw new Error(`not a page filename: ${filename}`);
  return filename === '.md' ? '.md' : filename.slice(0, -'.md'.length);
}

/** Page filename of a history directory name; the inverse of historySlug. */
export function filenameFromHistorySlug(slug: string): string {
  return slug === '.md' ? '.md' : `${slug}.md`;
}

export function historyDirFor(wikiDir: string, filename: string): string {
  return join(wikiDir, HISTORY_DIR, historySlug(filename));
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * When the current version of a page was recorded: the latest of the creation time, the update time, and the time the
 * last stored version was replaced. A name reused after its page was archived starts after the archived page.
 */
export function recordedSince(rows: HistoryRow[], created: string, updated: string = created): string {
  const last = rows[rows.length - 1];
  let since = created;
  for (const time of [updated, last?.supersededAt]) {
    if (time !== undefined && Date.parse(time) > Date.parse(since)) since = time;
  }
  return since;
}

/** Revision a page takes when its file has none: one past the last stored version. */
export function revisionAfterRows(rows: HistoryRow[]): number {
  return (rows[rows.length - 1]?.revision ?? 0) + 1;
}

/** Rows of a page's history, oldest first. Empty when the page has no history. */
export function readHistoryRows(wikiDir: string, filename: string): HistoryRow[] {
  const indexPath = join(historyDirFor(wikiDir, filename), INDEX_FILE);
  if (!existsSync(indexPath)) return [];
  return readFileSync(indexPath, 'utf-8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as HistoryRow);
}

/** Exact bytes of a stored version, or null when it is not stored. */
export function readSnapshotBytes(wikiDir: string, filename: string, revision: number): Buffer | null {
  const path = join(historyDirFor(wikiDir, filename), `${revision}.md`);
  return existsSync(path) ? readFileSync(path) : null;
}

function writeRowsUnsafe(dir: string, rows: HistoryRow[]): void {
  const text = rows.map(row => JSON.stringify(row)).join('\n');
  atomicWriteFileSync(join(dir, INDEX_FILE), text === '' ? '' : `${text}\n`);
}

/**
 * Store a replaced version and its row. MUST be called inside withWikiLock.
 * Keeps at most HISTORY_RETENTION stored versions; the oldest fold into one marker row.
 */
export function appendSnapshotUnsafe(wikiDir: string, filename: string, snapshot: HistorySnapshot): void {
  const dir = historyDirFor(wikiDir, filename);
  mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(join(dir, `${snapshot.revision}.md`), snapshot.bytes);

  const rows = readHistoryRows(wikiDir, filename);
  const row: HistoryRow = {
    revision: snapshot.revision,
    recordedAt: snapshot.recordedAt,
    supersededAt: snapshot.supersededAt,
    op: snapshot.op,
    ...(snapshot.requestId !== undefined ? { requestId: snapshot.requestId } : {}),
    ...(snapshot.archived ? { archived: true } : {}),
    sha256: sha256Hex(snapshot.bytes),
  };
  // A step repeated after an interruption stores the same version again: its row replaces the row it left, keeping the time it was recorded.
  const last = rows[rows.length - 1];
  if (last?.revision === row.revision && last.sha256 === row.sha256) {
    rows[rows.length - 1] = { ...row, recordedAt: last.recordedAt };
  } else {
    rows.push(row);
  }
  writeRowsUnsafe(dir, foldOldest(rows, dir));
}

/** Remove stored versions beyond the retention limit and fold their rows into one marker row. */
function foldOldest(rows: HistoryRow[], dir: string): HistoryRow[] {
  const marker = rows.find(row => row.merged !== undefined);
  const stored = rows.filter(row => row.merged === undefined);
  const excess = stored.length - HISTORY_RETENTION;
  if (excess <= 0) return rows;

  const folded = stored.slice(0, excess);
  for (const row of folded) rmSync(join(dir, `${row.revision}.md`), { force: true });
  const last = folded[folded.length - 1];
  // A marker keeps the revisions of the archive rows it folded, so the versions of an archived page stay apart from a reused name.
  const archivedRevisions = [
    ...(marker?.archivedRevisions ?? []),
    ...folded.filter(row => row.archived === true).map(row => row.revision),
  ];
  const folding: HistoryRow = {
    revision: last.revision,
    recordedAt: marker?.recordedAt ?? folded[0].recordedAt,
    supersededAt: last.supersededAt,
    ...(archivedRevisions.length > 0 ? { archivedRevisions } : {}),
    merged: { from: marker?.merged?.from ?? folded[0].revision, to: last.revision },
  };
  return [folding, ...rows.filter(row => row.merged === undefined && !folded.includes(row))];
}

/** True on the row that ends the versions of an archived page: a stored archive row, or a marker that folded one. */
function isArchiveBoundary(row: HistoryRow): boolean {
  return row.archived === true || (row.archivedRevisions?.length ?? 0) > 0;
}

/**
 * Lift the archive mark of a merge that an undo has reverted: the stored row of that merge request, or the marker that
 * folded the archived revision. The row stays as the version it was. MUST be called inside withWikiLock.
 */
export function unarchiveHistoryUnsafe(wikiDir: string, filename: string, mergeRequestId: string, revision: number): void {
  const dir = historyDirFor(wikiDir, filename);
  const rows = readHistoryRows(wikiDir, filename);
  const next = rows.map((row): HistoryRow => {
    if (row.archived === true && row.requestId === mergeRequestId) {
      const plain: HistoryRow = { ...row };
      delete plain.archived;
      return plain;
    }
    if (row.archivedRevisions?.includes(revision)) {
      const remaining = row.archivedRevisions.filter(item => item !== revision);
      const plain: HistoryRow = { ...row };
      delete plain.archivedRevisions;
      return remaining.length > 0 ? { ...plain, archivedRevisions: remaining } : plain;
    }
    return row;
  });
  if (next.some((row, index) => row !== rows[index])) writeRowsUnsafe(dir, next);
}

/**
 * Remove every stored version of this name, archived ones included, with its index. Used by a purge that deletes the
 * entry's content. MUST be called inside withWikiLock.
 */
export function removeAllHistoryUnsafe(wikiDir: string, filename: string): void {
  rmSync(historyDirFor(wikiDir, filename), { recursive: true, force: true });
}

/**
 * Remove the history of the page that holds this name now. Versions archived under the same name by a merge stay:
 * they are the rows up to and including the last archive row. MUST be called inside withWikiLock.
 */
export function removeCurrentHistoryUnsafe(wikiDir: string, filename: string): void {
  const dir = historyDirFor(wikiDir, filename);
  const rows = readHistoryRows(wikiDir, filename);
  const boundary = rows.map(isArchiveBoundary).lastIndexOf(true);
  if (boundary === -1) {
    rmSync(dir, { recursive: true, force: true });
    return;
  }
  for (const row of rows.slice(boundary + 1)) {
    if (row.merged === undefined) rmSync(join(dir, `${row.revision}.md`), { force: true });
  }
  writeRowsUnsafe(dir, rows.slice(0, boundary + 1));
}
