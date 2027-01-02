/**
 * Writes a copy of the reverie database that carries the changes of the memory library (`omc memory export --to reverie`).
 *
 * The original is only read: it is copied with its log and journal into a private folder, the copy is changed inside one transaction,
 * and the finished copy is published once, under a new name that must not exist. Nothing is created beside the original.
 *
 * Rows follow the pages of the library and of the registered projects. A page the reverie import wrote keeps its row id
 * (`imported_from.id`), and it changes its row only where the page changed in OMC since the import: its text, or its state (active,
 * replaced or withdrawn) as the import last set it in the journal. Any other page gets a row whose id is a digest of its file name and
 * creation time, so a repeat export gives the same id. A page the user deleted after the import is removed with its row.
 *
 * The copy keeps, in its table `omc_export`, the digest of each row the export wrote and the values the page had at that write; a later
 * write takes only the columns whose values changed since. Only a copy holds that table. The reverie reader
 * reports whether each recorded row still holds its digest, and the import reads that, so a change made in reverie is told from the
 * export's own write. A row with a digest is written or removed only while the reverie database still holds that digest, so a change
 * or a deletion made in reverie after the export is kept. A row without one follows the import's rules: an imported row is written only
 * while it reads as the import read it, and a page the user wrote gets a row only when no row of its id exists. A row whose private block
 * the page does not have is kept. Otherwise the page is skipped, and neither the row nor the copy is written for it. A new row, and a row
 * whose text changed, lose their vector, so `reverie reindex` counts them again. Links to a removed row are removed with it.
 *
 * Foreign keys are not enforced on the copy. A replacement may name a row that the copy does not hold, as the reverie reader takes it.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { listClaims } from '../../hooks/wiki/claims.js';
import { canonical, type PageState, pageStateOf } from '../../hooks/wiki/lifecycle.js';
import { type GlobalWiki, getWikiDir, listPages, readPage, type WikiRoot } from '../../hooks/wiki/storage.js';
import type { WikiImportedFrom, WikiLifecycle, WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { type FtsDatabase, openFtsDatabase } from '../../lib/fts-store.js';
import { globalWikiOf } from '../memory/global.js';
import { listProjects } from '../memory/projects.js';
import { importText } from './imported.js';
import { copyStable, ReverieDbError, readReverieDb, rowDigest, stableKey, toUtcIso } from './reverie-db.js';
import {
  changedByHand,
  identityOf,
  type Journal,
  ownRowId,
  pendingLanded,
  readJournal,
  reverieJournalFile,
  selectSnapshot,
} from './reverie-import.js';
import { mapReverieSnapshot } from './reverie-map.js';

type Db = FtsDatabase['db'];
type Layer = 'fact' | 'episode' | 'entity';
type Value = string | number | null;
type Values = Record<string, Value>;
type Row = Record<string, unknown>;
type Outcome = 'created' | 'text' | 'meta' | 'unchanged';
/** The columns a write of an imported row changes: all of them, the text and metadata columns, or the state (superseded_by) only. */
type Part = 'all' | 'text' | 'state';
/** What the export recorded for a row it wrote: the digest of the row, and the values the page had at that write. */
interface Recorded {
  readonly digest: string;
  readonly written: Values;
}

const REVERIE = 'reverie';
const LAYERS: readonly Layer[] = ['fact', 'episode', 'entity'];
const TABLE: Readonly<Record<Layer, string>> = { fact: 'facts', episode: 'episodes', entity: 'entities' };
const EPISODE_COLUMNS: readonly string[] = ['situation', 'action', 'outcome', 'preemptive'];
const EPISODE_HEADINGS: Readonly<Record<string, string>> = {
  Situation: 'situation',
  Action: 'action',
  Outcome: 'outcome',
  Preemptive: 'preemptive',
};
const TEXT_COLUMNS: Readonly<Record<Layer, readonly string[]>> = { fact: ['content'], episode: EPISODE_COLUMNS, entity: ['name'] };
const TEXT_COLUMN_NAMES: ReadonlySet<string> = new Set([...TEXT_COLUMNS.fact, ...TEXT_COLUMNS.episode, ...TEXT_COLUMNS.entity]);
const DATE_COLUMNS: ReadonlySet<string> = new Set(['created_at', 'valid_from']);
const SUPERSEDED_BY = 'superseded_by';
const EPISODE_TAG = 'type:episode';
const TYPE_PREFIX = 'type:';
const ENTITY_PREFIX = 'entity:';
/** The database file, its log and its journal. */
const SUFFIXES: readonly string[] = ['', '-wal', '-journal'];
/** Files that must not exist beside the output: a copy would read them as its own log. */
const OUTPUT_SIDE_SUFFIXES: readonly string[] = ['-wal', '-journal', '-shm'];
const PRIVATE_FILE_MODE = 0o600;
const ID_TAIL_CHARS = 8;
const NO_FILE = 'none';
/**
 * The copy's table of records: the digest the export wrote for each row it wrote, and the values the page had at that write. The reverie
 * reader reads the digests when the table is there. An empty digest marks an imported row the export withdrew: it is written again once
 * its page is back.
 */
const RECORD_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS omc_export (layer TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, written TEXT NOT NULL, PRIMARY KEY (layer, id))';
const DIGEST_CHUNK_BYTES = 1024 * 1024;

export type ReverieExportErrorCode = 'refused' | 'unreadable' | 'busy' | 'changed';

/** The copy is not written. `code` says why in a form the caller can branch on. */
export class ReverieExportError extends Error {
  readonly code: ReverieExportErrorCode;

  constructor(code: ReverieExportErrorCode, message: string) {
    super(message);
    this.name = 'ReverieExportError';
    this.code = code;
  }
}

export interface ReverieExportOptions {
  /** The project whose memory library is exported. */
  projectRoot: string;
  /** The reverie database. It is only read: the copy is made from it. */
  dbPath: string;
  /** The copy to write. It must not exist, and must not be the database or its log. */
  outPath: string;
  /** Only pages whose creation, update or lifecycle change is on or after this instant; null takes every page. */
  since: Date | null;
  /** Runs after the copy is changed and before it is published. Throwing here writes nothing. */
  beforePublish?: () => void;
}

export interface ReverieExportReport {
  outPath: string;
  /** SHA-256 of the database with its log and journal, before and after the export: the same value means the original did not change. */
  sourceSha256: string;
  /** Schema version of the original, as the reader reports it. */
  schemaVersion: number;
  /** Pages read from the library and the registered projects. */
  pages: number;
  /** Pages in the window of `since`. */
  scoped: number;
  created: number;
  /** Rows changed in their text or in other values. */
  updated: number;
  /** Rows that already hold what the library says, or that the library did not change since the import. */
  unchanged: number;
  withdrawn: number;
  /** Rows removed because the user deleted their page after the import. */
  removed: number;
  /** Rows whose vector was cleared, so that `reverie reindex` counts them again. */
  vectorsMarked: number;
  /** Pages and rows left out, with the reason. */
  skipped: string[];
  /** Superseded pages whose replacement has no page in the export; they keep the id the import recorded. */
  unresolved: string[];
}

interface Scope {
  readonly label: string;
  readonly root: WikiRoot;
  readonly dir: string;
  readonly pages: WikiPage[];
}

interface Item {
  readonly layer: Layer;
  readonly id: string;
  readonly page: WikiPage;
  readonly lifecycle: WikiLifecycle;
  readonly supersededBy: string | null;
  /** The identity of an imported page (its layer, id and creation time); null for a page the user wrote. */
  readonly key: string | null;
}

interface Plan {
  readonly items: Item[];
  readonly scoped: number;
  readonly pages: number;
  /** Left out pages and rows, with the reason. Writes add to it. */
  readonly skipped: string[];
  readonly unresolved: string[];
}

interface Target {
  readonly db: Db;
  readonly tables: ReadonlySet<string>;
  readonly columns: ReadonlyMap<string, ReadonlySet<string>>;
}

interface Counts {
  created: number;
  updated: number;
  unchanged: number;
  withdrawn: number;
  removed: number;
  vectorsMarked: number;
}

/** What the journal of the import says, and what the reverie database holds now, by entry key. */
interface Context {
  /** The state of each imported entry as the import last set it, with a pending change taken into account. */
  readonly states: Record<string, PageState>;
  /** Journal entries whose page is gone from the library, with the source digests the import recorded for them. */
  readonly removed: ReadonlyMap<string, readonly string[]>;
  /** The source digest of each row the reverie database holds now. */
  readonly digests: ReadonlyMap<string, string>;
}

/**
 * Writes the copy. Throws ReverieExportError when the output is refused, a page, a project or the import journal cannot be read, the copy
 * cannot be taken from a steady database, or the original changed during the export. On any throw nothing is published at `outPath`.
 */
export function exportReverieCopy(options: ReverieExportOptions): ReverieExportReport {
  const given = resolve(options.dbPath);
  if (!existsSync(given)) throw new ReverieExportError('refused', `the reverie database does not exist: ${given}`);
  // The log sits beside the real file, so a link is followed before the copy.
  const original = realpathSync.native(given);
  const out = resolve(options.outPath);
  refuseOutput(original, out);
  // Taken before anything is read, so a change made at any later point is seen by the check before publication.
  const sourceSha256 = digestOfDatabase(original);
  const snapshot = readSnapshot(original);
  const mapping = mapReverieSnapshot(selectSnapshot(snapshot, process.env, []));

  const root = globalWikiOf(options.projectRoot);
  const library = readScope(root, 'the library');
  const projects = readProjectScopes(library.dir);
  const scopes: Scope[] = [library, ...projects.scopes];
  const journal = journalOrRefuse();
  if (!existsSync(library.dir) && hasEntries(journal)) {
    throw new ReverieExportError('refused', `the library folder does not exist, but the reverie import journal has entries; no copy was written: ${library.dir}`);
  }
  const present = new Set(scopes.flatMap((scope) => scope.pages.flatMap((page) => {
    const key = identityOf(page);
    return key === null ? [] : [key];
  })));
  const removed = removedOf(journal, present);
  const head = [...projects.skipped, ...claimsLeftOut(scopes)];
  // A missing project folder hides its pages, so an entry of the journal may be one of them: no row is removed while a folder is missing.
  if (projects.skipped.length > 0 && removed.size > 0) {
    head.push(`${removed.size} rows are not removed: a project folder is missing, so the pages it holds cannot be seen`);
  }
  const ctx: Context = {
    states: statesOf(root, journal),
    removed: projects.skipped.length > 0 ? new Map<string, readonly string[]>() : removed,
    digests: new Map(mapping.journal.map((entry) => [entry.key, entry.sourceDigest])),
  };

  const counts: Counts = { created: 0, updated: 0, unchanged: 0, withdrawn: 0, removed: 0, vectorsMarked: 0 };
  let plan: Plan = { items: [], scoped: 0, pages: 0, skipped: [], unresolved: [] };
  const workDir = mkdtempSync(join(realpathSync.native(tmpdir()), 'omc-reverie-export-'));
  try {
    const copy = join(workDir, 'reverie.db');
    try {
      copyStable(original, copy);
    } catch (error) {
      throw asExportError(error);
    }
    const handle = openFtsDatabase(copy, 'DELETE');
    try {
      // The copy keeps the links as the reverie reader takes them: a replacement can name a row the copy does not hold, so foreign keys
      // are not enforced here. Rows are deleted by hand, with the links that name them.
      handle.db.exec('PRAGMA foreign_keys = OFF');
      const target = targetOf(handle.db);
      plan = planOf(scopes, options.since, target.tables);
      handle.db.exec('BEGIN IMMEDIATE');
      try {
        applyPlan(target, plan, ctx, counts);
        handle.db.exec('COMMIT');
      } catch (error) {
        handle.db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      handle.close();
    }
    options.beforePublish?.();
    if (digestOfDatabase(original) !== sourceSha256) {
      throw new ReverieExportError('changed', 'the reverie database changed during the export; no copy was written');
    }
    publish(copy, out);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  return {
    outPath: out,
    sourceSha256,
    schemaVersion: snapshot.schemaVersion,
    pages: plan.pages,
    scoped: plan.scoped,
    created: counts.created,
    updated: counts.updated,
    unchanged: counts.unchanged,
    withdrawn: counts.withdrawn,
    removed: counts.removed,
    vectorsMarked: counts.vectorsMarked,
    skipped: [...head, ...plan.skipped],
    unresolved: plan.unresolved,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLayer(value: unknown): value is Layer {
  return value === 'fact' || value === 'episode' || value === 'entity';
}

function samePath(a: string, b: string): boolean {
  // Windows and macOS file systems are case-insensitive by default.
  return process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Refuses an output that exists (also as a link, even a dangling one), that has a log or journal beside it, or that names the original
 * or its log files.
 */
function refuseOutput(original: string, out: string): void {
  if (lstatSync(out, { throwIfNoEntry: false }) !== undefined) {
    throw new ReverieExportError('refused', `--out already exists: ${out}`);
  }
  for (const suffix of OUTPUT_SIDE_SUFFIXES) {
    if (lstatSync(`${out}${suffix}`, { throwIfNoEntry: false }) !== undefined) {
      throw new ReverieExportError('refused', `a file named ${basename(out)}${suffix} exists beside --out; it would be read as part of the copy`);
    }
  }
  let parent: string;
  try {
    parent = realpathSync.native(dirname(out));
  } catch {
    throw new ReverieExportError('refused', `the folder of --out does not exist: ${dirname(out)}`);
  }
  const target = join(parent, basename(out));
  const source = realpathSync.native(original);
  const forbidden = SUFFIXES.map((suffix) => `${source}${suffix}`).concat(`${source}-shm`);
  if (forbidden.some((path) => samePath(path, target))) {
    throw new ReverieExportError('refused', '--out points to the reverie database or its log');
  }
}

/** The reader's failure as the export's: a busy or unreadable database is refused, and any other error is kept. */
function asExportError(error: unknown): unknown {
  if (!(error instanceof ReverieDbError)) return error;
  return new ReverieExportError(error.code === 'busy' ? 'busy' : 'unreadable', error.message);
}

function readSnapshot(path: string): ReturnType<typeof readReverieDb> {
  try {
    return readReverieDb(path);
  } catch (error) {
    throw asExportError(error);
  }
}

function fileDigest(file: string): string {
  try {
    const fd = openSync(file, 'r');
    try {
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(DIGEST_CHUNK_BYTES);
      for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) {
        hash.update(chunk.subarray(0, read));
      }
      return hash.digest('hex');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return NO_FILE;
    if (code === 'EBUSY' || code === 'EPERM') {
      throw new ReverieExportError('busy', `the reverie database is in use (${code}): ${file}`);
    }
    throw error;
  }
}

/** SHA-256 over the database file and each file beside it, so a change to the log or the journal is seen as a change to the original. */
function digestOfDatabase(path: string): string {
  const hash = createHash('sha256');
  for (const suffix of SUFFIXES) hash.update(`${suffix} ${fileDigest(`${path}${suffix}`)}\n`);
  return hash.digest('hex');
}

/**
 * Publishes the copy under a temporary name beside `out`, then links it to `out`. A link to a name that exists fails, so an existing file
 * is never replaced, and a copy that was cut short is never visible at `out`.
 */
function publish(copy: string, out: string): void {
  const temp = join(dirname(out), `.${basename(out)}.${randomUUID()}.tmp`);
  try {
    copyFileSync(copy, temp, constants.COPYFILE_EXCL);
    chmodSync(temp, PRIVATE_FILE_MODE);
    linkTo(temp, out);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Links the temporary name to `out`. A folder without hard links (exFAT, some network shares) is refused, and the folder is named. */
function linkTo(temp: string, out: string): void {
  try {
    linkSync(temp, out);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new ReverieExportError('refused', `--out appeared while the copy was written: ${out}`);
    }
    // Windows reports a folder of exFAT or FAT32, which has no hard links, as EISDIR.
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || (process.platform === 'win32' && code === 'EISDIR')) {
      throw new ReverieExportError('refused', `the folder of --out does not support hard links; choose another folder: ${dirname(out)}`);
    }
    throw error;
  }
}

function readScope(root: WikiRoot, label: string): Scope {
  let dir: string;
  let names: string[];
  try {
    dir = getWikiDir(root);
    names = listPages(root);
  } catch (error) {
    throw new ReverieExportError('unreadable', `${label} cannot be read: ${errorMessage(error)}`);
  }
  const pages = names.map((name) => {
    let page: WikiPage | null;
    try {
      page = readPage(root, name);
    } catch (error) {
      throw new ReverieExportError('unreadable', `${label} cannot be read: ${errorMessage(error)}`);
    }
    if (page === null) throw new ReverieExportError('unreadable', `${label}: the page ${name} cannot be read`);
    return page;
  });
  return { label, root, dir, pages };
}

/**
 * The wiki of each checkout of each registered project, once per folder. A checkout whose folder is gone is named in `skipped`: it has no
 * pages to export. An unreadable project refuses the export: skipping it would leave its changes out silently.
 */
function readProjectScopes(libraryDir: string): { scopes: Scope[]; skipped: string[] } {
  let projects: ReturnType<typeof listProjects>;
  try {
    projects = listProjects();
  } catch (error) {
    throw new ReverieExportError('unreadable', `the project registry cannot be read: ${errorMessage(error)}`);
  }
  const seen = new Set<string>([libraryDir]);
  const scopes: Scope[] = [];
  const skipped: string[] = [];
  for (const project of projects) {
    for (const checkout of project.paths) {
      try {
        statSync(checkout.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          skipped.push(`project ${project.name} at ${checkout.path}: the folder does not exist, so its pages are not in the copy`);
          continue;
        }
        throw new ReverieExportError('unreadable', `project ${project.name} cannot be read: ${errorMessage(error)}`);
      }
      let dir: string;
      try {
        dir = getWikiDir(checkout.path);
      } catch (error) {
        throw new ReverieExportError('unreadable', `project ${project.name} cannot be read: ${errorMessage(error)}`);
      }
      if (seen.has(dir)) continue;
      seen.add(dir);
      scopes.push(readScope(checkout.path, `project ${project.name}`));
    }
  }
  return { scopes, skipped };
}

/** Wiki claims are not rows of the reverie database, so the copy cannot carry them. Each scope that has some is named in `skipped`. */
function claimsLeftOut(scopes: readonly Scope[]): string[] {
  return scopes.flatMap((scope) => {
    let count: number;
    try {
      count = listClaims(scope.root).length;
    } catch (error) {
      throw new ReverieExportError('unreadable', `${scope.label}: its claims cannot be read: ${errorMessage(error)}`);
    }
    return count === 0 ? [] : [`${scope.label}: ${count} wiki claims are not in the copy; the reverie database has no table for them`];
  });
}

function journalOrRefuse(): Journal {
  try {
    return readJournal(reverieJournalFile());
  } catch (error) {
    throw new ReverieExportError('refused', errorMessage(error));
  }
}

function hasEntries(journal: Journal): boolean {
  return Object.values(journal.databases).some((entries) => Object.keys(entries).length > 0);
}

/** The state each entry has once the import's pending change is taken into account, as the import plans it. */
function statesOf(root: GlobalWiki, journal: Journal): Record<string, PageState> {
  const states: Record<string, PageState> = { ...journal.states };
  const pending = journal.pending;
  if (pending !== null && pendingLanded(root, pending)) states[pending.key] = pending.request.state;
  return states;
}

/**
 * The journal entries whose page is no longer in the library, by key, with the source digests the import recorded for them. A key is
 * removed only when no page of any scope has its identity, so a renamed page or a page moved between scopes is not removed.
 */
function removedOf(journal: Journal, present: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
  const removed = new Map<string, string[]>();
  for (const entries of Object.values(journal.databases)) {
    for (const entry of Object.values(entries)) {
      if (present.has(entry.key)) continue;
      removed.set(entry.key, [...(removed.get(entry.key) ?? []), entry.sourceDigest]);
    }
  }
  return removed;
}

function createdOf(frontmatter: WikiPageFrontmatter): string {
  return toUtcIso(frontmatter.created) ?? frontmatter.created;
}

/** Whether the last change of the page is on or after `since`. A page without a readable time is kept. */
function inWindow(frontmatter: WikiPageFrontmatter, since: Date | null): boolean {
  if (since === null) return true;
  const times = [frontmatter.created, frontmatter.updated, frontmatter.lifecycle_at]
    .map((text) => (text === undefined ? Number.NaN : Date.parse(text)))
    .filter((time) => Number.isFinite(time));
  return times.length === 0 || Math.max(...times) >= since.getTime();
}

/** The reverie source of a page imported from reverie, or undefined for a page the user wrote. */
function importedOf(page: WikiPage): WikiImportedFrom | undefined {
  const from = page.frontmatter.imported_from;
  return from?.system === REVERIE ? from : undefined;
}

function targetOf(db: Db): Target {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const columns = new Map<string, ReadonlySet<string>>();
  for (const table of tables) {
    const names = (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).map((row) => row.name);
    columns.set(table, new Set(names));
  }
  return { db, tables, columns };
}

function hasColumn(target: Target, table: string, column: string): boolean {
  return target.columns.get(table)?.has(column) ?? false;
}

function planOf(scopes: Scope[], since: Date | null, tables: ReadonlySet<string>): Plan {
  interface Found {
    readonly dir: string;
    readonly page: WikiPage;
    readonly layer: Layer;
    readonly id: string;
  }
  const found: Found[] = [];
  const idsByDir = new Map<string, Map<string, string>>();
  const scopeIds = scopes.map((scope) => ({ scope, ids: new Map<string, string>() }));
  for (const { scope, ids } of scopeIds) idsByDir.set(scope.dir, ids);
  // A page the import wrote takes its id before a page the user wrote: no row is written for a user's page that shares an imported id.
  const ordered = scopeIds.flatMap(({ scope, ids }) => scope.pages.map((page) => ({ scope, ids, page })));
  ordered.sort((a, b) => Number(importedOf(b.page) !== undefined) - Number(importedOf(a.page) !== undefined));
  const usedIds = new Map<string, string>();
  const skipped: string[] = [];
  let pages = 0;
  for (const { scope, ids, page } of ordered) {
    pages++;
    const imported = importedOf(page);
    const layer: unknown = imported !== undefined
      ? imported.layer
      : page.frontmatter.tags.includes(EPISODE_TAG) ? 'episode' : 'fact';
    if (!isLayer(layer)) {
      skipped.push(`${page.filename}: unknown layer ${String(layer)}`);
      continue;
    }
    const id = imported !== undefined && typeof imported.id === 'string' ? imported.id : ownRowId(page);
    const taken = usedIds.get(id);
    if (taken !== undefined) {
      skipped.push(`${page.filename}: the id is already used by ${taken}`);
      continue;
    }
    usedIds.set(id, page.filename);
    ids.set(page.filename, id);
    found.push({ dir: scope.dir, page, layer, id });
  }

  const items: Item[] = [];
  const unresolved: string[] = [];
  let scoped = 0;
  for (const entry of found) {
    const fm = entry.page.frontmatter;
    if (!inWindow(fm, since)) continue;
    scoped++;
    if (!tables.has(TABLE[entry.layer])) {
      skipped.push(`${entry.page.filename}: the reverie database has no ${TABLE[entry.layer]} table`);
      continue;
    }
    const imported = importedOf(entry.page);
    const key = imported === undefined ? null : identityOf(entry.page);
    if (imported !== undefined && key === null) {
      skipped.push(`${entry.page.filename}: an imported page without its creation time; not exported`);
      continue;
    }
    items.push({
      layer: entry.layer,
      id: entry.id,
      page: entry.page,
      lifecycle: fm.lifecycle ?? 'active',
      supersededBy: supersededBy(entry.page, idsByDir.get(entry.dir), unresolved),
      key,
    });
  }
  return { items, scoped, pages, skipped, unresolved };
}

/** The row id of the page that replaces this one, or null when the page is not superseded. */
function supersededBy(page: WikiPage, ids: Map<string, string> | undefined, unresolved: string[]): string | null {
  const fm = page.frontmatter;
  if (fm.lifecycle !== 'superseded') return null;
  const fallback = fm.imported_from?.superseded_by ?? null;
  if (fm.superseded_by === undefined) return fallback;
  const target = ids?.get(fm.superseded_by);
  if (target === undefined) unresolved.push(page.filename);
  return target ?? fallback;
}

function applyPlan(target: Target, plan: Plan, ctx: Context, counts: Counts): void {
  target.db.exec(RECORD_TABLE_SQL);
  counts.removed = removeByKeys(target, ctx, plan.skipped);
  for (const item of plan.items) {
    if (item.key === null) applyOwnPage(target, item, counts, plan.skipped);
    else applyImportedPage(target, item, item.key, ctx, counts, plan.skipped);
  }
}

/** A page the user wrote: its row is inserted, or updated, as the page says; a withdrawn page has no row. */
function applyOwnPage(target: Target, item: Item, counts: Counts, skipped: string[]): void {
  const current = rowOf(target, item.layer, item.id);
  const recorded = recordedOf(target, item.layer, item.id);
  if (!mayWriteOwn(current, recorded)) {
    skipped.push(`${item.page.filename}: its row is changed or deleted in the reverie database, or was not written by the export; not written`);
    return;
  }
  if (item.lifecycle === 'withdrawn') {
    if (deleteRow(target, item.layer, item.id)) counts.withdrawn++;
    return;
  }
  const values = desiredOf(item, current);
  if (values === null) {
    skipped.push(repeatedHeadingReason(item.page.filename));
    return;
  }
  count(counts, upsert(target, item, current, changedSince(recorded, values), 'all'));
  recordWrite(target, item.layer, item.id, values);
}

/**
 * A page the import wrote. Only what the page changed in OMC since the import is written: the text, or the state. A row the export wrote
 * before is written while the reverie database still holds what the export wrote; any other row is written only while it is the one the
 * import read. Nothing is inserted for a row that the reverie database does not hold.
 */
function applyImportedPage(target: Target, item: Item, key: string, ctx: Context, counts: Counts, skipped: string[]): void {
  const { page } = item;
  const now = pageStateOf(page);
  if (now === null) {
    skipped.push(`${page.filename}: its lifecycle is not known; not exported`);
    return;
  }
  const current = rowOf(target, item.layer, item.id);
  const recorded = recordedOf(target, item.layer, item.id);
  if (recorded !== undefined) {
    if (current === undefined && recorded.digest === '') {
      restoreImported(target, item, now, counts, skipped);
      return;
    }
    // The export wrote this row: a later change of the page is written while the reverie database still holds what the export wrote.
    if (current === undefined || !untouchedSinceExport(current, recorded.digest)) {
      skipped.push(`${page.filename}: the row changed or was deleted in the reverie database; the change made in OMC is not exported`);
      return;
    }
    if (now.kind === 'withdrawn') {
      withdrawImported(target, item, counts);
      return;
    }
    const values = desiredOf(item, current);
    if (values === null) {
      skipped.push(repeatedHeadingReason(page.filename));
      return;
    }
    const changed = changedSince(recorded, values);
    if (hidesPrivateBlock(item.layer, current, changed)) {
      skipped.push(`${page.filename}: the row holds a private block that the page does not have; the change made in OMC is not exported`);
      return;
    }
    count(counts, upsert(target, item, current, changed, 'all'));
    recordWrite(target, item.layer, item.id, values);
    return;
  }
  const expected: PageState = ctx.states[key] ?? { kind: 'active' };
  const stateChanged = canonical(now) !== canonical(expected);
  const textChanged = changedByHand(page);
  if (!stateChanged && !textChanged) {
    counts.unchanged++;
    return;
  }
  const digest = ctx.digests.get(key);
  if (current === undefined || digest === undefined) {
    skipped.push(`${page.filename}: the row is not read from the reverie database; the change made in OMC is not exported`);
    return;
  }
  if (digest !== page.frontmatter.imported_from?.source_digest) {
    skipped.push(`${page.filename}: the row changed in the reverie database; the change made in OMC is not exported`);
    return;
  }
  if (stateChanged && now.kind === 'withdrawn') {
    withdrawImported(target, item, counts);
    return;
  }
  let outcome: Outcome = 'unchanged';
  if (textChanged) {
    const values = desiredOf(item, current);
    if (values === null) {
      skipped.push(repeatedHeadingReason(page.filename));
      return;
    }
    if (hidesPrivateBlock(item.layer, current, values)) {
      skipped.push(`${page.filename}: the row holds a private block that the page does not have; the change made in OMC is not exported`);
      return;
    }
    outcome = merge(outcome, upsert(target, item, current, values, 'text'));
  }
  if (stateChanged) {
    // Only a page with a replacement has a state column: an episode or an entity has nothing to set here.
    const fresh = rowOf(target, item.layer, item.id);
    const values = desiredOf(item, fresh);
    if (values !== null) outcome = merge(outcome, upsert(target, item, fresh, values, 'state'));
  }
  if (outcome !== 'unchanged') {
    const values = desiredOf(item, rowOf(target, item.layer, item.id));
    if (values !== null) recordWrite(target, item.layer, item.id, values);
  }
  count(counts, outcome);
}

/** Removes the row of an imported page that was withdrawn. The copy keeps an empty digest for it, so the page is written again once it is back. */
function withdrawImported(target: Target, item: Item, counts: Counts): void {
  if (deleteRow(target, item.layer, item.id)) counts.withdrawn++;
  target.db.prepare('INSERT OR REPLACE INTO omc_export (layer, id, digest, written) VALUES (?, ?, ?, ?)').run(item.layer, item.id, '', '{}');
}

/**
 * An imported page whose row the export withdrew, and whose page is back: the row is written again as the page says. The links the row had
 * before the withdrawal were removed with it, and so was any private block the import removed from it; neither is written back, and the
 * report says so.
 */
function restoreImported(target: Target, item: Item, now: PageState, counts: Counts, skipped: string[]): void {
  if (now.kind === 'withdrawn') {
    counts.unchanged++;
    return;
  }
  const values = desiredOf(item, undefined);
  if (values === null) {
    skipped.push(repeatedHeadingReason(item.page.filename));
    return;
  }
  count(counts, upsert(target, item, undefined, values, 'all'));
  recordWrite(target, item.layer, item.id, values);
  skipped.push(
    `${item.page.filename}: the row is written again; the links it had before it was withdrawn, and any private block the import removed ` +
      'from it, are not written back',
  );
}

function repeatedHeadingReason(filename: string): string {
  return `${filename}: an episode with a repeated heading cannot be split into its parts; not exported`;
}

/** The outcome of the text and the state writes of one row: the text change wins, then a metadata change. */
function merge(first: Outcome, second: Outcome): Outcome {
  if (first === 'text' || second === 'text') return 'text';
  if (first === 'meta' || second === 'meta') return 'meta';
  return first;
}

function count(counts: Counts, outcome: Outcome): void {
  if (outcome === 'created') {
    counts.created++;
    counts.vectorsMarked++;
  } else if (outcome === 'text') {
    counts.updated++;
    counts.vectorsMarked++;
  } else if (outcome === 'meta') {
    counts.updated++;
  } else {
    counts.unchanged++;
  }
}

function rowOf(target: Target, layer: Layer, id: string): Row | undefined {
  return target.db.prepare(`SELECT * FROM ${TABLE[layer]} WHERE id = ?`).get(id) as Row | undefined;
}

/** What the export recorded for a row it wrote, or undefined when it wrote no row of this id. */
function recordedOf(target: Target, layer: Layer, id: string): Recorded | undefined {
  const found = target.db.prepare('SELECT digest, written FROM omc_export WHERE layer = ? AND id = ?').get(layer, id) as
    | { digest: string; written: string }
    | undefined;
  return found === undefined ? undefined : { digest: found.digest, written: JSON.parse(found.written) as Values };
}

/** The values a write takes: those that differ from the values the export wrote last. A row the export did not write takes all of them. */
function changedSince(recorded: Recorded | undefined, values: Values): Values {
  if (recorded === undefined) return values;
  const changed: Values = {};
  for (const [column, value] of Object.entries(values)) {
    if (!(column in recorded.written) || recorded.written[column] !== value) changed[column] = value;
  }
  return changed;
}

/** Whether the row is present and still holds the digest the export recorded for it. */
function untouchedSinceExport(current: Row | undefined, recorded: string): boolean {
  return current !== undefined && rowDigest(current) === recorded;
}

/**
 * Whether the export may write a page's own row. No row yet: the row is created. A row the export wrote: it is written only while it still
 * holds the digest the export recorded. Any other row is not the export's, so it is left alone.
 */
function mayWriteOwn(current: Row | undefined, recorded: Recorded | undefined): boolean {
  if (recorded === undefined) return current === undefined;
  return untouchedSinceExport(current, recorded.digest);
}

/** Records the digest of the row as the export left it, with the values the page had at this write. A row that is gone loses its record. */
function recordWrite(target: Target, layer: Layer, id: string, values: Values): void {
  const row = rowOf(target, layer, id);
  if (row === undefined) {
    target.db.prepare('DELETE FROM omc_export WHERE layer = ? AND id = ?').run(layer, id);
    return;
  }
  target.db
    .prepare('INSERT OR REPLACE INTO omc_export (layer, id, digest, written) VALUES (?, ?, ?, ?)')
    .run(layer, id, rowDigest(row), JSON.stringify(values));
}

/** Whether the row holds a private block that the values do not have: a write of the values would take the block out of the row. */
function hidesPrivateBlock(layer: Layer, current: Row, values: Values): boolean {
  return TEXT_COLUMNS[layer].some((column) => {
    const stored = current[column];
    if (!(column in values) || typeof stored !== 'string' || importText(stored) === stored) return false;
    const wanted = String(values[column] ?? '');
    return importText(wanted) === wanted;
  });
}

/**
 * Removes the rows of the pages the user deleted. A row is removed only while the reverie database still reads it as the import did;
 * a row that changed there, or that cannot be read, is kept and named in `skipped`.
 */
function removeByKeys(target: Target, ctx: Context, skipped: string[]): number {
  if (ctx.removed.size === 0) return 0;
  let removed = 0;
  for (const layer of LAYERS) {
    if (!target.tables.has(TABLE[layer])) continue;
    const rows = target.db.prepare(`SELECT * FROM ${TABLE[layer]}`).all() as Row[];
    for (const row of rows) {
      if (typeof row.id !== 'string' || typeof row.created_at !== 'string') continue;
      const createdAt = toUtcIso(row.created_at);
      if (createdAt === null) continue;
      const key = stableKey(layer, row.id, createdAt);
      const digests = ctx.removed.get(key);
      if (digests === undefined) continue;
      const recorded = recordedOf(target, layer, row.id);
      let unchanged: boolean;
      if (recorded !== undefined) {
        unchanged = untouchedSinceExport(row, recorded.digest);
      } else {
        const digest = ctx.digests.get(key);
        unchanged = digest !== undefined && digests.includes(digest);
      }
      if (!unchanged) {
        skipped.push(`${layer} ${row.id}: its page was removed in OMC, but the row changed in the reverie database or cannot be read; the row is kept`);
        continue;
      }
      if (deleteRow(target, layer, row.id)) removed++;
    }
  }
  return removed;
}

/** Deletes a row and the links that name it. Returns false when there was no such row. */
function deleteRow(target: Target, layer: Layer, id: string): boolean {
  const changes = target.db.prepare(`DELETE FROM ${TABLE[layer]} WHERE id = ?`).run(id).changes;
  if (changes === 0) return false;
  target.db.prepare('DELETE FROM omc_export WHERE layer = ? AND id = ?').run(layer, id);
  dropWhere(target, 'memory_edges', 'src_id = ? OR dst_id = ?', [id, id]);
  if (layer === 'entity') {
    dropWhere(target, 'entity_mentions', 'entity_id = ?', [id]);
  } else {
    dropWhere(target, 'fact_episode_links', 'fact_id = ? OR episode_id = ?', [id, id]);
    dropWhere(target, 'entity_mentions', 'memory_id = ?', [id]);
  }
  return true;
}

function dropWhere(target: Target, table: string, where: string, params: string[]): void {
  if (!target.tables.has(table)) return;
  target.db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...params);
}

/**
 * The split of an episode body written by the import: one `## Heading` section per filled part. Text before the first heading is the
 * situation. A heading that occurs twice makes the split uncertain (a part may hold a heading line of its own), so null is returned.
 */
function episodeParts(body: string): Record<string, string | null> | null {
  const parts: Record<string, string | null> = { situation: null, action: null, outcome: null, preemptive: null };
  if (body === '') return parts;
  const heads = [...body.matchAll(/^## (Situation|Action|Outcome|Preemptive)$/gm)];
  const names = heads.map((head) => head[1] ?? '');
  if (new Set(names).size !== names.length) return null;
  const lead = heads.length === 0 ? body : body.slice(0, heads[0]?.index ?? 0).trim();
  heads.forEach((head, index) => {
    const start = (head.index ?? 0) + head[0].length;
    const end = heads[index + 1]?.index ?? body.length;
    const column = EPISODE_HEADINGS[head[1] ?? ''];
    const text = body.slice(start, end).trim();
    if (column !== undefined && text !== '') parts[column] = text;
  });
  if (lead !== '') parts.situation = parts.situation === null ? lead : `${lead}\n\n${parts.situation}`;
  return parts;
}

function bodyOf(page: WikiPage): string {
  return page.content.trim();
}

function subtypeTagOf(tags: readonly string[]): string | null {
  const tag = tags.find((candidate) => candidate.startsWith(TYPE_PREFIX) && candidate.length > TYPE_PREFIX.length);
  return tag === undefined ? null : tag.slice(TYPE_PREFIX.length);
}

/** The values a row of the layer holds, as the page says them; null when an episode cannot be split. */
function desiredOf(item: Item, current: Row | undefined): Values | null {
  const fm = item.page.frontmatter;
  const imported = importedOf(item.page);
  const created = createdOf(fm);
  if (item.layer === 'fact') {
    const subtype = imported !== undefined ? (imported.subtype ?? null) : subtypeTagOf(fm.tags);
    const values: Values = {
      content: bodyOf(item.page),
      subtype,
      valid_from: fm.valid_from ?? imported?.valid_from ?? created,
      superseded_by: item.supersededBy,
      created_at: created,
      tags: JSON.stringify(fm.tags.filter((tag) => subtype === null || tag !== `${TYPE_PREFIX}${subtype}`)),
    };
    // A row of an OMC page takes the database's defaults for its source and confidence: the copy never rewrites them.
    if (imported !== undefined) {
      values.source = imported.source ?? null;
      values.confidence = imported.confidence ?? null;
    }
    return values;
  }
  if (item.layer === 'episode') {
    const parts = episodeParts(bodyOf(item.page));
    if (parts === null) return null;
    return {
      situation: parts.situation ?? null,
      action: parts.action ?? null,
      outcome: parts.outcome ?? null,
      preemptive: parts.preemptive ?? null,
      created_at: created,
      tags: JSON.stringify(fm.tags.filter((tag) => tag !== EPISODE_TAG)),
    };
  }
  // The import writes the id tail as the title of an entity that has no name.
  const typeTag = fm.tags.find((tag) => tag.startsWith(ENTITY_PREFIX));
  const entityType = typeTag === undefined ? String(current?.entity_type ?? 'unknown') : typeTag.slice(ENTITY_PREFIX.length);
  const tail = Array.from(item.id).slice(-ID_TAIL_CHARS).join('');
  const name = current !== undefined && fm.title === tail ? String(current.name) : fm.title;
  return { name, entity_type: entityType, created_at: created };
}

function contentHashOf(layer: Layer, values: Values): string {
  const text = layer === 'fact'
    ? String(values.content ?? '')
    : JSON.stringify(EPISODE_COLUMNS.map((column) => values[column] ?? null));
  return createHash('sha256').update(text).digest('hex');
}

function sameTags(current: unknown, value: Value): boolean {
  if (current === null || current === undefined || current === '') return value === '[]';
  if (typeof current !== 'string') return false;
  try {
    return JSON.stringify(JSON.parse(current)) === value;
  } catch {
    return false;
  }
}

function sameValue(column: string, current: unknown, value: Value): boolean {
  if (column === 'tags') return sameTags(current, value);
  if (DATE_COLUMNS.has(column)) return typeof current === 'string' && toUtcIso(current) === value;
  if (typeof current === 'string' && typeof value === 'string' && TEXT_COLUMN_NAMES.has(column)) {
    return current.trim() === value.trim();
  }
  return current === value;
}

function withoutAbsentColumns(target: Target, table: string, values: Values): Values {
  const kept: Values = {};
  for (const [column, value] of Object.entries(values)) {
    if (hasColumn(target, table, column)) kept[column] = value;
  }
  return kept;
}

/** Whether a column belongs to the part a write changes. */
function inPart(column: string, part: Part): boolean {
  if (part === 'all') return true;
  return (column === SUPERSEDED_BY) === (part === 'state');
}

/**
 * Inserts the row, or updates the columns of the part that differ. A new row leaves out the empty values, so the database gives them its
 * defaults. Clears the vector when the text changed.
 */
function upsert(target: Target, item: Item, current: Row | undefined, values: Values, part: Part): Outcome {
  const table = TABLE[item.layer];
  const wanted: Values = {};
  for (const [column, value] of Object.entries(withoutAbsentColumns(target, table, values))) {
    if (inPart(column, part)) wanted[column] = value;
  }
  if (current === undefined) {
    // Only a page the user wrote gets a row here; an imported page never does, so a row the reverie database lacks stays lacking.
    if (part !== 'all') return 'unchanged';
    const row: Values = { id: item.id };
    for (const [column, value] of Object.entries(wanted)) {
      if (value !== null) row[column] = value;
    }
    if (hasColumn(target, table, 'content_hash')) row.content_hash = contentHashOf(item.layer, values);
    const columns = Object.keys(row);
    target.db
      .prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map((column) => row[column] ?? null));
    return 'created';
  }
  const changes: Values = {};
  for (const [column, value] of Object.entries(wanted)) {
    if (!sameValue(column, current[column], value)) changes[column] = value;
  }
  if (Object.keys(changes).length === 0) return 'unchanged';
  const text = TEXT_COLUMNS[item.layer].some((column) => column in changes);
  if (text) {
    changes.embedding = null;
    // The hash covers the text the row holds after the write, which may have only some of its text columns in `values`.
    if (hasColumn(target, table, 'content_hash')) changes.content_hash = contentHashOf(item.layer, { ...(current as Values), ...changes });
  }
  const columns = Object.keys(changes);
  target.db
    .prepare(`UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`)
    .run(...columns.map((column) => changes[column] ?? null), item.id);
  return text ? 'text' : 'meta';
}
