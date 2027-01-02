/**
 * Read-only source for the import from a reverie memory database (schema versions 1 to 5).
 *
 * The original is never opened. The database, its log and its journal (when there are any) are copied into a private temporary directory, the
 * copy is read inside one deferred transaction, and the directory is removed afterwards. The copy is kept only when neither file
 * changed while it was copied, so a writer that commits during the read makes the read retry, and a read that keeps racing fails
 * as `busy`. Nothing is created, changed or checkpointed beside the original, and committed rows that are only in its log are
 * read. A table the import reads that is missing, or lacks a column, refuses the database as `unknown-schema`. Rows that cannot be
 * converted are skipped and listed in `skipped` with a reason; a value that is kept but wrong is listed in `notes`. Tables that are
 * absent, or too old for the schema version, are listed in `absent`. Vectors, clusters, counters, the decay clock and session state
 * are not read; only their row counts are reported in `omitted`. The table `omc_export`, which only an OMC copy holds, is read when it is
 * there: each row it records is reported as still holding its digest, or as changed.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sqliteErrorCode } from '../../../scripts/lib/sqlite-engine.mjs';
import { openFtsDatabase, openFtsDatabaseReadOnly, type FtsDatabase } from '../../lib/fts-store.js';

type Db = FtsDatabase['db'];

const LATEST_SCHEMA_VERSION = 5;
const DEFAULT_LEGACY_LINK_TYPE = 'evidence';
const COPY_ATTEMPTS = 5;
const COPY_RETRY_MS = 100;
const TRANSIENT_FS_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOENT']);
const COPY_DIR_PREFIX = 'omc-reverie-read-';
/** The files SQLite keeps beside a database: its write-ahead log and its rollback journal. */
const SIDE_SUFFIXES: readonly string[] = ['-wal', '-journal'];
const STALE_COPY_MS = 60 * 60 * 1000;
const PRIVATE_FILE_MODE = 0o600;
const COMPARE_CHUNK_BYTES = 1024 * 1024;
/** The table the OMC export keeps in its copy: the digest it wrote for each row. Only a copy has it. */
const EXPORT_RECORDS_TABLE = 'omc_export';
/** The table of each layer's rows, by the layer name a record uses. */
const TABLE_OF_LAYER: Readonly<Record<string, string>> = { fact: 'facts', episode: 'episodes', entity: 'entities' };
/** The columns a row's digest covers: its text and its metadata, not its vector or the time it was last read. */
const RECORDED_COLUMNS: readonly string[] = [
  'content', 'situation', 'action', 'outcome', 'preemptive', 'name', 'entity_type', 'subtype', 'source', 'confidence', 'valid_from',
  'superseded_by', 'created_at', 'tags',
];

const FACT_COLUMNS: readonly string[] = [
  'id', 'content', 'content_hash', 'subtype', 'source', 'confidence', 'valid_from', 'superseded_by', 'created_at', 'accessed_at',
];
const EPISODE_COLUMNS: readonly string[] = [
  'id', 'situation', 'action', 'outcome', 'preemptive', 'content_hash', 'created_at', 'accessed_at',
];
const ENTITY_COLUMNS: readonly string[] = ['id', 'name', 'entity_type', 'created_at'];
const MENTION_COLUMNS: readonly string[] = ['memory_id', 'entity_id', 'role'];
const EDGE_COLUMNS: readonly string[] = ['src_id', 'dst_id', 'edge_type', 'weight', 'created_at'];
const LEGACY_LINK_COLUMNS: readonly string[] = ['fact_id', 'episode_id', 'link_type'];

export type ReverieDbErrorCode = 'missing' | 'busy' | 'unreadable' | 'unknown-schema';

/** The database cannot be read for the import; `code` says why in a form the caller can branch on. */
export class ReverieDbError extends Error {
  readonly code: ReverieDbErrorCode;

  constructor(code: ReverieDbErrorCode, message: string) {
    super(message);
    this.name = 'ReverieDbError';
    this.code = code;
  }
}

export interface ReverieFact {
  id: string;
  /** Stable key from the fact id and the UTC created time; it does not depend on the database file. */
  key: string;
  content: string;
  contentHash: string;
  subtype: string | null;
  source: string | null;
  confidence: number | null;
  /** UTC, ISO 8601 with milliseconds. */
  validFrom: string;
  /** UTC, ISO 8601 with milliseconds. */
  createdAt: string;
  accessedAt: string | null;
  supersededBy: string | null;
  tags: string[];
}

export interface ReverieEpisode {
  id: string;
  key: string;
  situation: string | null;
  action: string | null;
  outcome: string | null;
  preemptive: string | null;
  contentHash: string;
  createdAt: string;
  accessedAt: string | null;
  tags: string[];
}

export interface ReverieEntity {
  id: string;
  name: string;
  entityType: string;
  createdAt: string | null;
}

export interface ReverieMention {
  memoryId: string;
  entityId: string;
  role: string | null;
}

/** A row of memory_edges (schema 5 and later). */
export interface ReverieEdge {
  srcId: string;
  dstId: string;
  edgeType: string;
  weight: number | null;
  createdAt: string | null;
}

/** A row of fact_episode_links (schema 1 to 4). A NULL link type is read as 'evidence'. */
export interface ReverieLegacyLink {
  factId: string;
  episodeId: string;
  linkType: string;
}

/** A replacement: `from` is the replaced fact, and `to` is the fact that replaces it (`from.superseded_by`). */
export interface ReverieSupersession {
  from: string;
  to: string;
}

export interface ReverieChains {
  /** A replacement that points to a fact id which is not in the database. */
  broken: { from: string; missing: string }[];
  /** Replacement loops; each entry lists the fact ids of one loop. */
  cycles: string[][];
}

/** Row counts of the data the import does not read. */
export interface ReverieOmitted {
  /** Non-NULL embeddings of facts, episodes and entities, plus the rows of embedding_cache. */
  vectors: number;
  /** Rows of clusters. */
  groups: number;
  /** Rows of daily_stats (schema 3 and later). */
  counters: number;
  /** Rows of decay_state (schema 3 and later). */
  clock: number;
  /** Rows of sessions. */
  sessions: number;
}

/** A row that was read but cannot be imported; `reason` says which value is wrong. */
export interface ReverieSkipped {
  table: string;
  id: string | null;
  reason: string;
}

/** An auxiliary table, or a table that is not part of this schema version; the import does not read it. */
export interface ReverieAbsent {
  table: string;
  reason: string;
}

/** A value that was kept in the snapshot although it is wrong; `field` names it and `reason` says what is wrong. */
export interface ReverieNote {
  table: string;
  id: string | null;
  field: string;
  reason: string;
}

export interface ReverieSnapshot {
  schemaVersion: number;
  facts: ReverieFact[];
  episodes: ReverieEpisode[];
  entities: ReverieEntity[];
  mentions: ReverieMention[];
  edges: ReverieEdge[];
  legacyLinks: ReverieLegacyLink[];
  /** Every replacement in the fact table, including facts that were skipped above. */
  supersessions: ReverieSupersession[];
  chains: ReverieChains;
  omitted: ReverieOmitted;
  skipped: ReverieSkipped[];
  notes: ReverieNote[];
  absent: ReverieAbsent[];
  /** A DELETE in reverie leaves no row, so this database holds no record of deleted entries. */
  deletedEntries: 'not-recorded';
  /**
   * The rows the OMC export wrote into a copy, by `rowKey(layer, id)`: true while the row still holds the digest the export recorded, false
   * once it changed. Empty when the database has no export table. Optional, because a snapshot that is not read from a database has none.
   */
  exportRecords?: ReadonlyMap<string, boolean>;
}

interface FactRow {
  id: unknown;
  content: unknown;
  content_hash: unknown;
  subtype: unknown;
  source: unknown;
  confidence: unknown;
  valid_from: unknown;
  superseded_by: unknown;
  created_at: unknown;
  accessed_at: unknown;
  tags?: unknown;
}

interface EpisodeRow {
  id: unknown;
  situation: unknown;
  action: unknown;
  outcome: unknown;
  preemptive: unknown;
  content_hash: unknown;
  created_at: unknown;
  accessed_at: unknown;
  tags?: unknown;
}

interface EntityRow {
  id: unknown;
  name: unknown;
  entity_type: unknown;
  created_at: unknown;
}

interface MentionRow {
  memory_id: unknown;
  entity_id: unknown;
  role: unknown;
}

interface EdgeRow {
  src_id: unknown;
  dst_id: unknown;
  edge_type: unknown;
  weight: unknown;
  created_at: unknown;
}

interface LegacyLinkRow {
  fact_id: unknown;
  episode_id: unknown;
  link_type: unknown;
}

interface ExportRecordRow {
  layer: string;
  id: string;
  digest: string;
}

/** A row that cannot be imported. Thrown by the converters and turned into a `ReverieSkipped` entry. */
class RowSkip extends Error {}

/**
 * Reads a reverie database without writing to it. The original is copied, never opened, so no file is created beside it. Throws
 * ReverieDbError when the file is missing, busy, unreadable, lacks a table the import reads, or its schema version is unknown or
 * newer than this reader.
 */
export function readReverieDb(path: string): ReverieSnapshot {
  if (!existsSync(path)) throw new ReverieDbError('missing', 'the reverie database file does not exist');
  // SQLite keeps the log beside the file the path resolves to, so the log is found from the resolved path, not the link.
  const source = resolveDatabasePath(path);
  removeStaleCopies(Date.now());
  const dir = makeCopyDir();
  try {
    const copy = join(dir, 'reverie.db');
    copyStable(source, copy);
    rollBackHotJournal(copy);
    const opened = openReadOnly(copy);
    try {
      return opened.db.transaction(() => readAll(opened.db)).deferred();
    } catch (error) {
      throw asDbError(error);
    } finally {
      opened.close();
    }
  } finally {
    removeCopyDir(dir);
  }
}

/** The file a path names, with every link followed. A file that is gone by then is `missing`, as it is at the check before. */
function resolveDatabasePath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new ReverieDbError('missing', 'the reverie database file does not exist');
    throw new ReverieDbError('unreadable', `the reverie database cannot be read (${code ?? 'unknown error'})`);
  }
}

/** A new private directory for one read. Without one the read cannot start, and the reason is the system's. */
function makeCopyDir(): string {
  try {
    return realpathSync.native(mkdtempSync(join(tmpdir(), COPY_DIR_PREFIX)));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new ReverieDbError('unreadable', `a temporary directory cannot be made in ${tmpdir()} (${code})`);
  }
}

/**
 * Removes a copy directory. A failure is reported with its path as a process warning, so it neither replaces the result of the read
 * nor the error that ended it.
 */
function removeCopyDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    process.emitWarning(`the temporary copy of the reverie database cannot be removed: ${dir} (${code})`);
  }
}

/**
 * Removes the copy directories of earlier reads that are older than an hour. Only directories with this prefix that belong to the
 * current user are taken, and links are never followed: a link is skipped even when it points to a copy directory.
 */
function removeStaleCopies(now: number): void {
  const root = tmpdir();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    process.emitWarning(`the temporary directory cannot be listed to remove old copies: ${root} (${code})`);
    return;
  }
  for (const name of names) {
    if (!name.startsWith(COPY_DIR_PREFIX)) continue;
    const path = join(root, name);
    let stat: Stats;
    try {
      stat = lstatSync(path);
    } catch {
      continue; // Gone since the listing.
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) continue;
    if (now - stat.mtimeMs < STALE_COPY_MS) continue;
    removeCopyDir(path);
  }
}

/**
 * Copies the database with its log and journal to `copy`, `${copy}-wal` and `${copy}-journal`, and keeps the copy only when its bytes equal
 * the source's once the copy is made. A writer that commits in between makes the attempt repeat. The last failing attempt decides the
 * error: a file error other than EBUSY is `unreadable` with its code, and a copy that kept changing is `busy`.
 */
export function copyStable(source: string, copy: string): void {
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt += 1) {
    lastError = undefined;
    try {
      for (const suffix of SIDE_SUFFIXES) rmSync(`${copy}${suffix}`, { force: true });
      rmSync(copy, { force: true });
      copyFileSync(source, copy);
      chmodSync(copy, PRIVATE_FILE_MODE);
      for (const suffix of SIDE_SUFFIXES) {
        if (!existsSync(`${source}${suffix}`)) continue;
        copyFileSync(`${source}${suffix}`, `${copy}${suffix}`);
        chmodSync(`${copy}${suffix}`, PRIVATE_FILE_MODE);
      }
      if (matchesSource(source, copy)) return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && !existsSync(source)) {
        throw new ReverieDbError('missing', 'the reverie database file does not exist');
      }
      if (code === undefined || !TRANSIENT_FS_CODES.has(code)) throw unreadableCopy(copy, code);
      lastError = code;
    }
    // A writer holds the file or is committing: wait for it before the next attempt.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, COPY_RETRY_MS);
  }
  if (lastError !== undefined && lastError !== 'EBUSY') throw unreadableCopy(copy, lastError);
  throw new ReverieDbError('busy', 'the reverie database kept changing while it was copied; try again later');
}

function unreadableCopy(copy: string, code: string | undefined): ReverieDbError {
  const reason = code === undefined ? '' : ` (${code})`;
  return new ReverieDbError('unreadable', `the reverie database cannot be copied to ${dirname(copy)}${reason}`);
}

/** True when the database, its log and its journal are the same bytes in the copy as in the source. An absent file must be absent in both. */
function matchesSource(source: string, copy: string): boolean {
  return sameFile(source, copy) && SIDE_SUFFIXES.every((suffix) => sameFile(`${source}${suffix}`, `${copy}${suffix}`));
}

function sameFile(a: string, b: string): boolean {
  const statA = statSync(a, { throwIfNoEntry: false });
  const statB = statSync(b, { throwIfNoEntry: false });
  if (statA === undefined || statB === undefined) return statA === statB;
  if (statA.size !== statB.size) return false;
  const fdA = openSync(a, 'r');
  try {
    const fdB = openSync(b, 'r');
    try {
      return sameChunks(fdA, fdB, statA.size);
    } finally {
      closeSync(fdB);
    }
  } finally {
    closeSync(fdA);
  }
}

/** Compares two files of `size` bytes one chunk at a time, so a large database is never held in memory whole. */
function sameChunks(fdA: number, fdB: number, size: number): boolean {
  const left = Buffer.alloc(Math.min(COMPARE_CHUNK_BYTES, size));
  const right = Buffer.alloc(left.length);
  for (let offset = 0; offset < size; offset += left.length) {
    const length = Math.min(left.length, size - offset);
    if (readChunk(fdA, left, length, offset) !== length) return false;
    if (readChunk(fdB, right, length, offset) !== length) return false;
    if (!left.subarray(0, length).equals(right.subarray(0, length))) return false;
  }
  return true;
}

/** Reads up to `length` bytes at `position`; returns fewer only at the end of the file. */
function readChunk(fd: number, buffer: Buffer, length: number, position: number): number {
  let total = 0;
  while (total < length) {
    const read = readSync(fd, buffer, total, length - total, position + total);
    if (read === 0) break;
    total += read;
  }
  return total;
}

/** ISO 8601 in UTC with milliseconds, from a SQLite `datetime()` text (UTC) or an RFC 3339 text (any offset). */
export function toUtcIso(raw: string): string | null {
  const text = raw.trim();
  let candidate: string;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) candidate = `${text.replace(' ', 'T')}Z`;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(text)) candidate = text;
  else return null;
  const millis = Date.parse(candidate);
  return Number.isNaN(millis) ? null : new Date(millis).toISOString();
}

function openReadOnly(path: string): FtsDatabase {
  try {
    return openFtsDatabaseReadOnly(path);
  } catch (error) {
    throw asDbError(error);
  }
}

/**
 * A hot rollback journal is rolled back by a writable open; a read-only open cannot do it and fails with SQLITE_READONLY_ROLLBACK. The copy
 * is private, so the rollback does not touch the original.
 */
function rollBackHotJournal(copy: string): void {
  if (!existsSync(`${copy}-journal`)) return;
  try {
    openFtsDatabase(copy, 'DELETE').close();
  } catch (error) {
    throw asDbError(error);
  }
}

/** Maps SQLite errors by prefix, so an extended code such as SQLITE_BUSY_SNAPSHOT maps like its primary code. */
function asDbError(error: unknown): unknown {
  if (error instanceof ReverieDbError) return error;
  const code = sqliteErrorCode(error);
  if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) {
    return new ReverieDbError('busy', `the reverie database is locked by a writer (${code}); try again later`);
  }
  if (code.startsWith('SQLITE_')) return new ReverieDbError('unreadable', `the reverie database cannot be read (${code})`);
  // node:sqlite reports every SQLite failure as ERR_SQLITE_ERROR, and sqliteErrorCode names only some of the primary codes.
  if ((error as { code?: unknown } | null)?.code === 'ERR_SQLITE_ERROR') {
    return new ReverieDbError('unreadable', 'the reverie database cannot be read (ERR_SQLITE_ERROR)');
  }
  return error;
}

function readSchemaVersion(db: Db): number {
  const hasMigrations = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (hasMigrations === undefined) {
    throw new ReverieDbError('unknown-schema', 'there is no schema_migrations table, so the schema version is unknown');
  }
  const { version } = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as {
    version: number;
  };
  if (!Number.isInteger(version) || version < 1 || version > LATEST_SCHEMA_VERSION) {
    throw new ReverieDbError(
      'unknown-schema',
      `schema version ${version} is not supported; versions 1 to ${LATEST_SCHEMA_VERSION} are`,
    );
  }
  return version;
}

/** Why the table cannot be read with these columns, or null when it can. */
function tableProblem(db: Db, table: string, columns: readonly string[]): string | null {
  const found = new Set(
    (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map((column) => column.name),
  );
  if (found.size === 0) return 'table is missing';
  const missing = columns.filter((column) => !found.has(column));
  return missing.length > 0 ? `columns are missing: ${missing.join(', ')}` : null;
}

/** Throws unknown-schema when a table the import reads in this schema version is missing or lacks a column. */
function requireTable(db: Db, table: string, columns: readonly string[]): void {
  const problem = tableProblem(db, table, columns);
  if (problem !== null) {
    throw new ReverieDbError('unknown-schema', `table ${table} is needed by the import: ${problem}`);
  }
}

/** True when an auxiliary table can be read with these columns; otherwise records why in `absent`. */
function optionalTable(db: Db, table: string, columns: readonly string[], absent: ReverieAbsent[]): boolean {
  const problem = tableProblem(db, table, columns);
  if (problem === null) return true;
  absent.push({ table, reason: problem });
  return false;
}

function countRows(db: Db, sql: string): number {
  return (db.prepare(sql).get() as { n: number }).n;
}

function selectSql(table: string, columns: readonly string[], order: string): string {
  return `SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${order}`;
}

function readAll(db: Db): ReverieSnapshot {
  const version = readSchemaVersion(db);
  const absent: ReverieAbsent[] = [];
  const skipped: ReverieSkipped[] = [];
  const notes: ReverieNote[] = [];
  const omitted: ReverieOmitted = { vectors: 0, groups: 0, counters: 0, clock: 0, sessions: 0 };
  // Tables added by a later schema version are reported as absent, with the version that adds them.
  const expectedIn = (table: string, schema: number): boolean => {
    if (version >= schema) return true;
    absent.push({ table, reason: `not in schema ${version}: the table was added in schema ${schema}` });
    return false;
  };
  // The tags column is added by migration 2; schema 1 has none, so its facts and episodes carry no tags.
  const tagColumns: readonly string[] = version >= 2 ? ['tags'] : [];

  requireTable(db, 'facts', [...FACT_COLUMNS, ...tagColumns, 'embedding']);
  const factRows = db.prepare(selectSql('facts', [...FACT_COLUMNS, ...tagColumns], 'id')).all() as FactRow[];

  const supersessions: ReverieSupersession[] = [];
  const chainLinks: ChainLink[] = [];
  for (const row of factRows) {
    if (typeof row.id !== 'string') continue;
    const target = typeof row.superseded_by === 'string' ? row.superseded_by : null;
    chainLinks.push({ id: row.id, supersededBy: target });
    if (target !== null) supersessions.push({ from: row.id, to: target });
  }

  const facts: ReverieFact[] = [];
  for (const row of factRows) {
    try {
      facts.push(parseFact(row, notes));
    } catch (error) {
      skipped.push(skipOf('facts', row.id, error));
    }
  }

  requireTable(db, 'episodes', [...EPISODE_COLUMNS, ...tagColumns, 'embedding']);
  const episodes: ReverieEpisode[] = [];
  for (const row of db.prepare(selectSql('episodes', [...EPISODE_COLUMNS, ...tagColumns], 'id')).all() as EpisodeRow[]) {
    try {
      episodes.push(parseEpisode(row, notes));
    } catch (error) {
      skipped.push(skipOf('episodes', row.id, error));
    }
  }

  const entities: ReverieEntity[] = [];
  const mentions: ReverieMention[] = [];
  const edges: ReverieEdge[] = [];
  const legacyLinks: ReverieLegacyLink[] = [];
  if (expectedIn('entities', 5)) {
    requireTable(db, 'entities', [...ENTITY_COLUMNS, 'embedding']);
    for (const row of db.prepare(selectSql('entities', ENTITY_COLUMNS, 'id')).all() as EntityRow[]) {
      try {
        entities.push(parseEntity(row));
      } catch (error) {
        skipped.push(skipOf('entities', row.id, error));
      }
    }
  }
  if (expectedIn('entity_mentions', 5)) {
    requireTable(db, 'entity_mentions', MENTION_COLUMNS);
    for (const row of db
      .prepare(selectSql('entity_mentions', MENTION_COLUMNS, 'memory_id, entity_id'))
      .all() as MentionRow[]) {
      try {
        mentions.push(parseMention(row));
      } catch (error) {
        skipped.push(skipOf('entity_mentions', null, error));
      }
    }
  }
  if (expectedIn('memory_edges', 5)) {
    requireTable(db, 'memory_edges', EDGE_COLUMNS);
    for (const row of db
      .prepare(selectSql('memory_edges', EDGE_COLUMNS, 'src_id, dst_id, edge_type'))
      .all() as EdgeRow[]) {
      try {
        edges.push(parseEdge(row));
      } catch (error) {
        skipped.push(skipOf('memory_edges', null, error));
      }
    }
  }
  if (version < 5) {
    requireTable(db, 'fact_episode_links', LEGACY_LINK_COLUMNS);
    for (const row of db
      .prepare(selectSql('fact_episode_links', LEGACY_LINK_COLUMNS, 'fact_id, episode_id'))
      .all() as LegacyLinkRow[]) {
      try {
        legacyLinks.push(parseLegacyLink(row));
      } catch (error) {
        skipped.push(skipOf('fact_episode_links', null, error));
      }
    }
  }

  omitted.vectors += countRows(db, 'SELECT COUNT(*) AS n FROM facts WHERE embedding IS NOT NULL');
  omitted.vectors += countRows(db, 'SELECT COUNT(*) AS n FROM episodes WHERE embedding IS NOT NULL');
  if (version >= 5) {
    omitted.vectors += countRows(db, 'SELECT COUNT(*) AS n FROM entities WHERE embedding IS NOT NULL');
  }
  if (optionalTable(db, 'embedding_cache', ['embedding'], absent)) {
    omitted.vectors += countRows(db, 'SELECT COUNT(*) AS n FROM embedding_cache');
  }
  if (optionalTable(db, 'clusters', ['id'], absent)) {
    omitted.groups = countRows(db, 'SELECT COUNT(*) AS n FROM clusters');
  }
  if (expectedIn('daily_stats', 3) && optionalTable(db, 'daily_stats', ['date'], absent)) {
    omitted.counters = countRows(db, 'SELECT COUNT(*) AS n FROM daily_stats');
  }
  if (expectedIn('decay_state', 3) && optionalTable(db, 'decay_state', ['id'], absent)) {
    omitted.clock = countRows(db, 'SELECT COUNT(*) AS n FROM decay_state');
  }
  if (optionalTable(db, 'sessions', ['id'], absent)) {
    omitted.sessions = countRows(db, 'SELECT COUNT(*) AS n FROM sessions');
  }
  const exportRecords = readExportRecords(db, absent);

  return {
    schemaVersion: version,
    facts,
    episodes,
    entities,
    mentions,
    edges,
    legacyLinks,
    supersessions,
    chains: findChains(chainLinks),
    omitted,
    skipped,
    notes,
    absent,
    deletedEntries: 'not-recorded',
    exportRecords,
  };
}

/**
 * The export records of a copy made by the OMC export: for each row the export wrote, whether the row still holds the digest it recorded.
 * A database without the table has none, and a record whose row is gone is not reported.
 */
function readExportRecords(db: Db, absent: ReverieAbsent[]): Map<string, boolean> {
  const records = new Map<string, boolean>();
  const found = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(EXPORT_RECORDS_TABLE);
  if (found === undefined || !optionalTable(db, EXPORT_RECORDS_TABLE, ['layer', 'id', 'digest'], absent)) return records;
  for (const record of db.prepare(`SELECT layer, id, digest FROM ${EXPORT_RECORDS_TABLE}`).all() as ExportRecordRow[]) {
    const table: string | undefined = TABLE_OF_LAYER[record.layer];
    if (table === undefined) continue;
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(record.id) as Record<string, unknown> | undefined;
    if (row === undefined) continue;
    records.set(rowKey(record.layer, record.id), rowDigest(row) === record.digest);
  }
  return records;
}

/** The key of a row in the export records: its layer and its id. */
export function rowKey(layer: string, id: string): string {
  return `${layer}\n${id}`;
}

/** The digest of the recorded columns of a raw row: the same row has the same digest in a copy and in the reverie database it came from. */
export function rowDigest(row: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(JSON.stringify(RECORDED_COLUMNS.map((column) => row[column] ?? null))).digest('hex');
}

function skipOf(table: string, id: unknown, error: unknown): ReverieSkipped {
  if (!(error instanceof RowSkip)) throw error;
  return { table, id: typeof id === 'string' ? id : null, reason: error.message };
}

function requiredText(value: unknown, field: string): string {
  if (typeof value === 'string') return value;
  throw new RowSkip(`${field} is missing or is not text`);
}

function optionalText(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : requiredText(value, field);
}

function optionalNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  throw new RowSkip(`${field} is not a number`);
}

function utcDate(value: unknown, field: string): string {
  const iso = typeof value === 'string' ? toUtcIso(value) : null;
  if (iso === null) throw new RowSkip(`${field} is missing or is not a valid date`);
  return iso;
}

function optionalUtcDate(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : utcDate(value, field);
}

/** An unreadable `accessed_at` keeps the row with a null time; the problem is reported in `notes`. */
function accessedAtOf(table: string, id: string, value: unknown, notes: ReverieNote[]): string | null {
  if (value === null || value === undefined) return null;
  const iso = typeof value === 'string' ? toUtcIso(value) : null;
  if (iso !== null) return iso;
  notes.push({ table, id, field: 'accessed_at', reason: 'accessed_at is not a valid date; the row is kept without it' });
  return null;
}

/** Tags are a JSON array of strings; NULL, an empty text and JSON null read as no tags, as in reverie. */
function tagsOf(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value !== 'string') throw new RowSkip('tags is not text');
  const text = value.trim();
  if (text === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RowSkip('tags is not valid JSON');
  }
  if (parsed === null) return [];
  if (!Array.isArray(parsed) || !parsed.every((tag) => typeof tag === 'string')) {
    throw new RowSkip('tags is not a JSON array of strings');
  }
  return parsed as string[];
}

/** The key of a memory row: a digest of its kind, its id and its UTC created time. */
export function stableKey(kind: 'fact' | 'episode' | 'entity', id: string, createdAt: string): string {
  return createHash('sha256').update(`${kind}\n${id}\n${createdAt}`).digest('hex');
}

function parseFact(row: FactRow, notes: ReverieNote[]): ReverieFact {
  const id = requiredText(row.id, 'id');
  const createdAt = utcDate(row.created_at, 'created_at');
  return {
    id,
    key: stableKey('fact', id, createdAt),
    content: requiredText(row.content, 'content'),
    contentHash: requiredText(row.content_hash, 'content_hash'),
    subtype: optionalText(row.subtype, 'subtype'),
    source: optionalText(row.source, 'source'),
    confidence: optionalNumber(row.confidence, 'confidence'),
    validFrom: utcDate(row.valid_from, 'valid_from'),
    createdAt,
    accessedAt: accessedAtOf('facts', id, row.accessed_at, notes),
    supersededBy: optionalText(row.superseded_by, 'superseded_by'),
    tags: tagsOf(row.tags),
  };
}

function parseEpisode(row: EpisodeRow, notes: ReverieNote[]): ReverieEpisode {
  const id = requiredText(row.id, 'id');
  const createdAt = utcDate(row.created_at, 'created_at');
  return {
    id,
    key: stableKey('episode', id, createdAt),
    situation: optionalText(row.situation, 'situation'),
    action: optionalText(row.action, 'action'),
    outcome: optionalText(row.outcome, 'outcome'),
    preemptive: optionalText(row.preemptive, 'preemptive'),
    contentHash: requiredText(row.content_hash, 'content_hash'),
    createdAt,
    accessedAt: accessedAtOf('episodes', id, row.accessed_at, notes),
    tags: tagsOf(row.tags),
  };
}

function parseEntity(row: EntityRow): ReverieEntity {
  return {
    id: requiredText(row.id, 'id'),
    name: requiredText(row.name, 'name'),
    entityType: requiredText(row.entity_type, 'entity_type'),
    createdAt: optionalUtcDate(row.created_at, 'created_at'),
  };
}

function parseMention(row: MentionRow): ReverieMention {
  return {
    memoryId: requiredText(row.memory_id, 'memory_id'),
    entityId: requiredText(row.entity_id, 'entity_id'),
    role: optionalText(row.role, 'role'),
  };
}

function parseEdge(row: EdgeRow): ReverieEdge {
  return {
    srcId: requiredText(row.src_id, 'src_id'),
    dstId: requiredText(row.dst_id, 'dst_id'),
    edgeType: requiredText(row.edge_type, 'edge_type'),
    weight: optionalNumber(row.weight, 'weight'),
    createdAt: optionalUtcDate(row.created_at, 'created_at'),
  };
}

function parseLegacyLink(row: LegacyLinkRow): ReverieLegacyLink {
  return {
    factId: requiredText(row.fact_id, 'fact_id'),
    episodeId: requiredText(row.episode_id, 'episode_id'),
    linkType: optionalText(row.link_type, 'link_type') ?? DEFAULT_LEGACY_LINK_TYPE,
  };
}

interface ChainLink {
  id: string;
  supersededBy: string | null;
}

/**
 * Walks each replacement chain once. A chain ends at a fact with no replacement; it is broken when it points to a missing id
 * and cyclic when it returns to a fact already on the walk. Every fact has at most one replacement, so each walk is linear.
 */
function findChains(links: readonly ChainLink[]): ReverieChains {
  const next = new Map<string, string | null>(links.map((link): [string, string | null] => [link.id, link.supersededBy]));
  const broken: { from: string; missing: string }[] = [];
  const cycles: string[][] = [];
  const done = new Set<string>();
  for (const start of next.keys()) {
    const path: string[] = [];
    const onPath = new Set<string>();
    let current: string | null = start;
    while (current !== null && !done.has(current)) {
      if (onPath.has(current)) {
        cycles.push(path.slice(path.indexOf(current)));
        break;
      }
      onPath.add(current);
      path.push(current);
      const target: string | null = next.get(current) ?? null;
      if (target !== null && !next.has(target)) {
        broken.push({ from: current, missing: target });
        break;
      }
      current = target;
    }
    for (const id of path) done.add(id);
  }
  return { broken, cycles };
}
