/**
 * Copies of the text of an entry in the stores the purge does not change: what is searched, how, and what is reported.
 *
 * The search only reads, and nothing it finds is removed: the copies are listed for the user. Each store that the register
 * marks `purge: no` with `content: true` is read here, except the stores in OUTSIDE_STORES, whose copies listCopies already
 * names as outside OMC. A store that is neither read nor outside is reported as not checked, and uncoveredStores names it, so
 * the test of the register stops.
 *
 * How a place is read:
 * - a file is read whole, up to READ_LIMIT_BYTES; a larger file is listed as not checked and its text is not searched;
 * - a gzip file (.gz) is decompressed, and its output has the same limit;
 * - a SQLite database (.db, .sqlite, .sqlite3) is queried through its engine, table by table, so its size is not limited;
 *   a database that cannot be opened or queried is listed as not checked, with the engine's reason;
 * - a folder is walked, up to MAX_FILES_PER_STORE files per store, and the plain files of a store are read up to
 *   STORE_READ_BUDGET_BYTES in all; the rest is listed as not checked;
 * - a link is never followed: it is listed as not checked;
 * - the write-ahead and shared-memory files of a database (-wal, -shm) are not read on their own: the engine reads them with the
 *   database.
 *
 * A copy is the whole text of the entry (`exact`) when the text is MIN_LINE characters or more, or one of its lines of at least
 * MIN_LINE characters (`partial`). A shorter text is only a possible copy (`partial`), since a short text occurs by chance. Each
 * text is also matched in its JSON-escaped form, so a copy inside a JSON line is found. A summary, or a text reworded so that it
 * keeps no such line, is not found: the search does not claim to find it.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { join, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { type FtsDatabase, openFtsDatabaseReadOnly } from '../../lib/fts-store.js';
import { noProjectOf } from '../../lib/memory-location.js';
import { sameCanonicalPath } from '../../lib/worktree-paths.js';
import { readEntry } from './entries.js';
import { globalWikiOf } from './global.js';
import { entryIdOf, type PurgeScope } from './purge.js';
import { listProjects, type ProjectEntry, resolveProject } from './projects.js';
import { MEMORY_STORES, type MemoryStore } from './stores.js';

/** The largest file, in bytes, that is read whole. The output of a gzip file has the same limit. */
export const READ_LIMIT_BYTES = 8 * 1024 * 1024;
/** The most bytes of plain files read in one store. Past it the rest is listed as not checked; a database is not counted. */
export const STORE_READ_BUDGET_BYTES = 64 * 1024 * 1024;
/** The most files walked in one store. The rest of the store is listed as not checked. */
export const MAX_FILES_PER_STORE = 5000;
/** The shortest line of an entry that counts as a partial copy; shorter lines are too common to mean a copy. */
export const MIN_LINE = 30;

const READ_LIMIT_TEXT = sizeText(READ_LIMIT_BYTES);
const FILE_LIMIT_REASON = `more than ${MAX_FILES_PER_STORE} files: the rest is not read`;
const DATABASE_FILE = /\.(db|sqlite3?)$/i;
const DATABASE_SIDE_FILE = /\.(db|sqlite3?)-(wal|shm)$/i;
const GZIP_FILE = /\.gz$/i;
/** The most column tests one query holds. SQLite limits the depth of an expression, so a longer list is asked in several queries. */
const MAX_TERMS_PER_QUERY = 500;
/** The order the kinds of needle are asked in: a copy of the whole text is the stronger result, so it is asked first. */
const MATCH_ORDER: readonly CopyMatch[] = ['exact', 'partial'];

/** A size for a reason: in MiB when it is at least one MiB, else in bytes. */
function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;
}

/** `exact`: the whole text is in the place. `partial`: one of its lines is. */
export type CopyMatch = 'exact' | 'partial';

/** A place that holds the text of the entry, as a whole or in part. Nothing is changed in it. */
export interface StoreCopy {
  storeId: string;
  path: string;
  match: CopyMatch;
}

/** A place the search did not read, with the reason. Its text is not known to be free of the entry. */
export interface UncheckedPlace {
  storeId: string;
  path: string;
  reason: string;
}

export interface StoreCopyList {
  copies: StoreCopy[];
  unchecked: UncheckedPlace[];
}

/** The text searched for: the body of an entry, or its title when the body is empty. */
export interface SearchedText {
  title: string;
  body: string;
}

export interface TextSearch {
  /** The folders whose project stores are searched. Computer stores are searched once, from the project given. Default: the project. */
  projects?: readonly string[];
  /** The stores to search. Default: the register of the memory stores. */
  stores?: readonly MemoryStore[];
  /** Paths the purge changes in this run: they are left out, so a copy the run removes is not named as one left behind. */
  handled?: readonly string[];
  /** The most bytes of plain files read in one store. Default: STORE_READ_BUDGET_BYTES. */
  readBudget?: number;
}

/** Stores whose copies are outside OMC: OMC has no path for them, and listCopies names them with the copies outside OMC. */
const OUTSIDE_STORES: ReadonlySet<string> = new Set(['claude-notes']);

/** The stores the search reads: the register's `purge: no` stores with content, except the ones in OUTSIDE_STORES. */
const READ_STORES: ReadonlySet<string> = new Set([
  'project-memory',
  'notepad',
  'plan-notepads',
  'decision-trail',
  'shared-memory',
  'observations',
  'auto-memory',
  'media-memory',
  'mem-index',
  'output-index',
  'skills',
  'learned-skills',
  'transcripts',
  'memory-sync',
  'agent-replay',
  'memory-remote',
  'blacklist',
  'memory-inbox',
  'session-journal',
  'session-summaries',
  'claude-memory-history',
  'branch-notes',
  'session-imports',
  'observation-corpora',
  'skill-curator',
  'tuner-skills',
  'ralph-progress',
  'memory-palace',
]);

interface Needle {
  text: string;
  match: CopyMatch;
}

/** How a store is read: the paths the purge changes, which are left out, and the most bytes of plain files read in the store. */
interface ReadOptions {
  handled: readonly string[];
  readBudget: number;
}

type Outcome = { match: CopyMatch | null } | { reason: string };

/** The stores the search must read: content stores the purge does not change, other than the ones outside OMC. */
function needsSearch(store: MemoryStore): boolean {
  return store.content && store.purge.kind === 'no' && !OUTSIDE_STORES.has(store.id);
}

/** Stores the register says hold text, that the search does not read. Empty when every one is read. */
export function uncoveredStores(stores: readonly MemoryStore[] = MEMORY_STORES): string[] {
  return stores.filter(store => needsSearch(store) && !READ_STORES.has(store.id)).map(store => store.id);
}

/** Searches the stores for the text of an entry. Reads only: a place that fails is listed as not checked, and the rest goes on. */
export function findTextCopies(project: string, text: SearchedText, search: TextSearch = {}): StoreCopyList {
  const result: StoreCopyList = { copies: [], unchecked: [] };
  const needles = needlesOf(text);
  if (needles.length === 0) return result;
  const projects = search.projects ?? [project];
  const options: ReadOptions = { handled: search.handled ?? [], readBudget: search.readBudget ?? STORE_READ_BUDGET_BYTES };
  for (const store of search.stores ?? MEMORY_STORES) {
    if (!needsSearch(store)) continue;
    if (!READ_STORES.has(store.id)) {
      result.unchecked.push({ storeId: store.id, path: project, reason: 'the search does not read this store yet' });
      continue;
    }
    searchStore(store, store.scope === 'computer' ? [project] : projects, needles, result, options);
  }
  // A project searched both from a subfolder and from its checkout root lists the same place twice.
  result.unchecked = [...new Map(result.unchecked.map((place): [string, UncheckedPlace] => [`${place.storeId}\n${place.path}\n${place.reason}`, place])).values()];
  return result;
}

/** The other stores are searched only with the memory switch on (OMC_MEMORY=1); without it the delete looks at none of them, as before. */
export function storeSearchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return memorySwitch('memory', env);
}

/**
 * Searches the stores for the text of an entry, found by its id. When the entry cannot be read, one line says the stores are not
 * checked: the text that would be searched for is not there. `handled` lists the paths the purge changes in this run.
 */
export function findEntryCopies(
  project: string,
  id: string,
  scope: PurgeScope = 'project',
  handled: readonly string[] = [],
): StoreCopyList {
  if (!storeSearchEnabled()) return { copies: [], unchecked: [] };
  const text = entryTextOf(project, id, scope);
  if (text === null) {
    return {
      copies: [],
      unchecked: [{ storeId: 'all stores', path: project, reason: "the entry's text cannot be read, so its copies are not searched" }],
    };
  }
  const folders = foldersOf(project, scope);
  const result = findTextCopies(project, text, { projects: folders.projects, handled });
  if (folders.problem !== null) {
    result.unchecked.push({
      storeId: 'projects',
      path: project,
      reason: `the registered projects cannot be read, so their stores are not searched: ${folders.problem}`,
    });
  }
  return result;
}

/** The text of the entry without its title heading: a copy of the text holds the body, and the page keeps the heading before it. */
function entryTextOf(project: string, id: string, scope: PurgeScope): SearchedText | null {
  try {
    const record = readEntry(scope === 'global' ? globalWikiOf(project) : project, entryIdOf(id));
    if (record === null) return null;
    const heading = `# ${record.title}`;
    const content = record.content.trim();
    const body = content.startsWith(heading) ? content.slice(heading.length).trim() : content;
    return { title: record.title, body };
  } catch {
    return null;
  }
}

/**
 * The folders whose project stores are searched. A project entry: this checkout and the checkouts of its storage that the registry lists,
 * its worktrees included. A library entry: this checkout and the checkouts of every registered project. A checkout that no longer exists
 * is left out, as the purge leaves it out. The home directory is not a project: as this checkout it is left out, but the registered
 * checkouts are searched all the same.
 */
function foldersOf(project: string, scope: PurgeScope): { projects: string[]; problem: string | null } {
  const own: string[] = scope === 'global' && noProjectOf(project)?.kind === 'home' ? [] : [project];
  try {
    const entries = scope === 'project' ? storageOf(project) : listProjects();
    const checkouts = entries
      .flatMap(entry => entry.paths.map(checkout => checkout.path))
      .filter(path => existsSync(path) && !sameCanonicalPath(path, project));
    return { projects: [...own, ...new Set(checkouts)], problem: null };
  } catch (error) {
    return { projects: own, problem: errorMessage(error) };
  }
}

/** The registry entry of the project's storage, as a list: empty when the project is not registered. */
function storageOf(project: string): ProjectEntry[] {
  const entry = resolveProject(project);
  return entry === null ? [] : [entry];
}

/** The needles of a text: the whole text, and its lines of at least MIN_LINE characters; each also in its JSON-escaped form. */
function needlesOf(text: SearchedText): Needle[] {
  const body = text.body.trim();
  const whole = body !== '' ? body : text.title.trim();
  if (whole === '') return [];
  const needles: Needle[] = [];
  const seen = new Set<string>();
  const add = (value: string, match: CopyMatch): void => {
    for (const variant of [value, JSON.stringify(value).slice(1, -1)]) {
      if (seen.has(variant)) continue;
      seen.add(variant);
      needles.push({ text: variant, match });
    }
  };
  // A short text occurs by chance, so a copy of it is only a possible copy.
  add(whole, whole.length >= MIN_LINE ? 'exact' : 'partial');
  for (const line of [...body.split('\n'), text.title]) {
    const trimmed = line.trim();
    if (trimmed.length >= MIN_LINE) add(trimmed, 'partial');
  }
  return needles;
}

/** The strongest match among the needles: `exact` as soon as the whole text is found, `partial` for a line, null for none. */
function bestMatch(needles: readonly Needle[], contains: (text: string) => boolean): CopyMatch | null {
  let best: CopyMatch | null = null;
  for (const needle of needles) {
    if (!contains(needle.text)) continue;
    if (needle.match === 'exact') return 'exact';
    best = 'partial';
  }
  return best;
}

function searchStore(
  store: MemoryStore,
  roots: readonly string[],
  needles: readonly Needle[],
  result: StoreCopyList,
  options: ReadOptions,
): void {
  const places = new Map<string, number>();
  for (const root of roots) {
    let paths: readonly string[];
    try {
      paths = store.locate(root);
    } catch (error) {
      result.unchecked.push({ storeId: store.id, path: root, reason: `the place cannot be located: ${errorMessage(error)}` });
      continue;
    }
    for (const path of paths) collectFiles(store.id, path, places, result.unchecked, options.handled);
  }
  let budget = options.readBudget;
  const overBudget: string[] = [];
  for (const [path, size] of places) {
    // A file past the read limit is not read at all, so it does not use the budget.
    if (!DATABASE_FILE.test(path) && size <= READ_LIMIT_BYTES) {
      if (size > budget) {
        overBudget.push(path);
        continue;
      }
      budget -= size;
    }
    const outcome = scanFile(path, size, needles);
    if ('reason' in outcome) {
      result.unchecked.push({ storeId: store.id, path, reason: outcome.reason });
    } else if (outcome.match !== null) {
      result.copies.push({ storeId: store.id, path, match: outcome.match });
    }
  }
  // One line for every file the budget did not reach: the first is named, and the count says how many there are.
  const [first] = overBudget;
  if (first !== undefined) {
    result.unchecked.push({
      storeId: store.id,
      path: first,
      reason: `the read budget of ${sizeText(options.readBudget)} for this store is used up: ${overBudget.length} file(s) not read, this is the first`,
    });
  }
}

/** Adds the files under a place, with their sizes. A link, or a folder that cannot be listed, is listed as not checked. */
function collectFiles(
  storeId: string,
  path: string,
  places: Map<string, number>,
  unchecked: UncheckedPlace[],
  handled: readonly string[],
): void {
  if (handled.some(folder => path === folder || path.startsWith(folder + sep))) return;
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    // A place that does not exist holds no copy.
    if (!isCode(error, 'ENOENT')) unchecked.push({ storeId, path, reason: `cannot be read: ${errorMessage(error)}` });
    return;
  }
  if (stat.isSymbolicLink()) {
    unchecked.push({ storeId, path, reason: 'a link, not followed, so not read' });
    return;
  }
  if (stat.isFile()) {
    // The engine reads the write-ahead and shared-memory files of a database with the database, so they are not read on their own.
    if (DATABASE_SIDE_FILE.test(path)) return;
    if (places.size >= MAX_FILES_PER_STORE) return limitReached(storeId, path, unchecked);
    places.set(path, stat.size);
    return;
  }
  if (!stat.isDirectory()) return;
  let names: string[];
  try {
    names = readdirSync(path).sort();
  } catch (error) {
    unchecked.push({ storeId, path, reason: `the folder cannot be listed: ${errorMessage(error)}` });
    return;
  }
  for (const name of names) collectFiles(storeId, join(path, name), places, unchecked, handled);
}

function limitReached(storeId: string, path: string, unchecked: UncheckedPlace[]): void {
  if (!unchecked.some(place => place.storeId === storeId && place.reason === FILE_LIMIT_REASON)) {
    unchecked.push({ storeId, path, reason: FILE_LIMIT_REASON });
  }
}

function scanFile(path: string, size: number, needles: readonly Needle[]): Outcome {
  if (DATABASE_FILE.test(path)) return scanDatabase(path, needles);
  if (size > READ_LIMIT_BYTES) return { reason: `larger than the read limit of ${READ_LIMIT_TEXT}: not read` };
  let text: Buffer;
  try {
    const raw = readFileSync(path);
    text = GZIP_FILE.test(path) ? gunzipSync(raw, { maxOutputLength: READ_LIMIT_BYTES }) : raw;
  } catch (error) {
    // zlib reports an output past maxOutputLength as a RangeError; any other failure is a damaged file.
    if (GZIP_FILE.test(path) && error instanceof RangeError) {
      return { reason: `decompressed text larger than the read limit of ${READ_LIMIT_TEXT}: not read` };
    }
    return { reason: `cannot be read: ${errorMessage(error)}` };
  }
  return { match: bestMatch(needles, needle => text.includes(needle)) };
}

function scanDatabase(path: string, needles: readonly Needle[]): Outcome {
  let database: FtsDatabase;
  try {
    database = openFtsDatabaseReadOnly(path);
  } catch (error) {
    return { reason: `database cannot be opened: ${errorMessage(error)}` };
  }
  try {
    return { match: matchInDatabase(database.db, needles) };
  } catch (error) {
    return { reason: `database cannot be read: ${errorMessage(error)}` };
  } finally {
    database.close();
  }
}

/** Looks for the needles in every column of every table: a row that holds the text is a copy. */
function matchInDatabase(db: FtsDatabase['db'], needles: readonly Needle[]): CopyMatch | null {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{
    name: string;
  }>;
  let best: CopyMatch | null = null;
  for (const table of tables) {
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(table.name) as Array<{ name: string }>;
    if (columns.length === 0) continue;
    const match = matchInTable(db, table.name, columns.map(column => column.name), needles);
    if (match === 'exact') return match;
    if (match !== null) best = match;
  }
  return best;
}

/**
 * The strongest match of the needles in one table. Each query tests every needle in every column, as many needles per query as
 * MAX_TERMS_PER_QUERY allows, so the table is scanned once per query and not once per needle.
 */
function matchInTable(db: FtsDatabase['db'], table: string, columns: readonly string[], needles: readonly Needle[]): CopyMatch | null {
  const perQuery = Math.max(1, Math.floor(MAX_TERMS_PER_QUERY / columns.length));
  for (const match of MATCH_ORDER) {
    const texts = needles.filter(needle => needle.match === match).map(needle => needle.text);
    for (let start = 0; start < texts.length; start += perQuery) {
      if (rowHoldsAny(db, table, columns, texts.slice(start, start + perQuery))) return match;
    }
  }
  return null;
}

/** True when a row of the table holds one of the texts in one of the columns. */
function rowHoldsAny(db: FtsDatabase['db'], table: string, columns: readonly string[], texts: readonly string[]): boolean {
  const params: Record<string, string> = {};
  texts.forEach((text, index) => {
    params[`n${index}`] = text;
  });
  const where = columns.flatMap(column => texts.map((_, index) => `instr(CAST(${quoteName(column)} AS TEXT), @n${index}) > 0`)).join(' OR ');
  return db.prepare(`SELECT 1 FROM ${quoteName(table)} WHERE ${where} LIMIT 1`).get(params) !== undefined;
}

function quoteName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
