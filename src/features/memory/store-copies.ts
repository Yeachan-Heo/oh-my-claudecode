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
 * text is also matched in its JSON-escaped form, so a copy inside a JSON line is found. A line that keeps most of the entry's words is a
 * possible copy (`similar`). A summary that keeps fewer words, or a text in another language, is not found: the search does not claim
 * to find it.
 *
 * The rows of a copy are the places the purge can change: each line of a plain text file, as its number and its text without the
 * line break and a carriage return; each row of a database, as its table, rowid, column and the column's text. A gzip file, a table
 * without a rowid (WITHOUT ROWID, or a column named rowid), a virtual table (such as an FTS index) and the tables it keeps its index in
 * have no rows: their copies are listed without one, so they are not removable here.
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
import { type CopyRow, entryIdOf, type PurgeScope } from './purge.js';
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
/** The fewest letters a word needs to count for a summary or a reworded text: shorter words are too common to mean a copy. */
const MIN_WORD_LETTERS = 4;
/** The fewest words an entry needs before its lines are checked for a summary or a reworded text. */
const SIMILAR_MIN_WORDS = 4;
/** A line is a possible copy when it keeps this many of the entry's words, and at least this share of them. */
const SIMILAR_MIN_SHARED = 3;
const SIMILAR_SHARE = 0.5;
/** Scripts whose words are often two characters long and unspaced: two characters count as a word there. */
const SHORT_WORD_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
/** Splits text into words for the summary check. */
const WORDS = new Intl.Segmenter('und', { granularity: 'word' });
/** The rows read at a time when a database is checked for a summary, a reworded text, or a short word. */
const ROW_PAGE = 500;

const READ_LIMIT_TEXT = sizeText(READ_LIMIT_BYTES);
const FILE_LIMIT_REASON = `more than ${MAX_FILES_PER_STORE} files: the rest is not read`;
const DATABASE_FILE = /\.(db|sqlite3?)$/i;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const DATABASE_SIDE_FILE = /\.(db|sqlite3?)-(wal|shm)$/i;
const GZIP_FILE = /\.gz$/i;
const VIRTUAL_TABLE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i;
/** The most column tests one query holds. SQLite limits the depth of an expression, so a longer list is asked in several queries. */
const MAX_TERMS_PER_QUERY = 500;
/** The order the kinds of needle are asked in: a copy of the whole text is the stronger result, so it is asked first. */
const MATCH_ORDER: readonly NeedleMatch[] = ['exact', 'partial'];

/** A size for a reason: in MiB when it is at least one MiB, else in bytes. */
function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;
}

/** `exact`: the whole text is in the place. `partial`: one of its lines is, or a short text is. `similar`: a line keeps most of its words. */
export type CopyMatch = 'exact' | 'partial' | 'similar';

/** The matches a search for the needles gives: the needles are looked for as they are. */
type NeedleMatch = 'exact' | 'partial';

/**
 * A place that holds the text of the entry, as a whole or in part. Nothing is changed in it. `rows` are the rows of the place that hold
 * the copy; it is empty when none can be named, as with a gzip file or a table without a rowid.
 */
export interface StoreCopy {
  storeId: string;
  path: string;
  match: CopyMatch;
  rows: CopyRow[];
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
  'events-session-summaries',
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
  'replan-hints',
  'ultragoal-decisions',
  'wishes',
]);

/** The events database holds the session summaries in these tables. Only events-session-summaries searches them, so a copy in them is named once. */
const SUMMARY_TABLES: ReadonlySet<string> = new Set(['summaries', 'session_summaries']);

/**
 * Whether a store searches a table of a database. observations and events-session-summaries share the events database and split its
 * tables between them; every other store searches all the tables of its databases.
 */
function searchesTable(storeId: string, table: string): boolean {
  if (storeId !== 'observations' && storeId !== 'events-session-summaries') return true;
  return SUMMARY_TABLES.has(table) === (storeId === 'events-session-summaries');
}

interface Needle {
  text: string;
  match: NeedleMatch;
}

/** The words of an entry, and how many of them a line must hold to be a possible copy. */
interface SimilarWords {
  words: ReadonlySet<string>;
  need: number;
}

/** What a store is searched for: the needles, and the words of the entry for a summary or a reworded text. */
interface Pattern {
  needles: readonly Needle[];
  similar: SimilarWords | null;
}

/** How a store is read: the paths the purge changes, which are left out, and the most bytes of plain files read in the store. */
interface ReadOptions {
  handled: readonly string[];
  readBudget: number;
}

type Outcome = { match: CopyMatch | null; rows: CopyRow[] } | { reason: string };

/** A table of a database with its columns. `plain` is false for a virtual table and for the tables it keeps its index in. */
interface TableInfo {
  name: string;
  columns: string[];
  plain: boolean;
}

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
  const pattern = patternOf(text);
  if (pattern.needles.length === 0) return result;
  const projects = search.projects ?? [project];
  const options: ReadOptions = { handled: search.handled ?? [], readBudget: search.readBudget ?? STORE_READ_BUDGET_BYTES };
  for (const store of search.stores ?? MEMORY_STORES) {
    if (!needsSearch(store)) continue;
    if (!READ_STORES.has(store.id)) {
      result.unchecked.push({ storeId: store.id, path: project, reason: 'the search does not read this store yet' });
      continue;
    }
    searchStore(store, store.scope === 'computer' ? [project] : projects, pattern, result, options);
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
export function entryTextOf(project: string, id: string, scope: PurgeScope): SearchedText | null {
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

/** A piece of the entry's text that a copy's place still holds: where it is, and the text found there. */
export interface LeftText {
  place: string;
  text: string;
}

/**
 * The text of the entry that a copy's place still holds, checked after the rows of the copy were removed. A line of any length counts when it has
 * a letter or a digit, so a short line that is left is named, where the rows need MIN_LINE characters; a short one counts as a whole word only, or wherever it occurs when it has a script without spaces. A place that cannot be checked is
 * named with the reason, so it is never taken for gone.
 */
export function leftTextIn(copy: StoreCopy, text: SearchedText): LeftText[] {
  if (!existsSync(copy.path)) return [];
  const fragments = fragmentsOf(text);
  try {
    return DATABASE_FILE.test(copy.path) ? databaseTextLeft(copy.path, copy.storeId, fragments) : fileTextLeft(copy.path, fragments);
  } catch (error) {
    return [{ place: 'cannot be checked', text: errorMessage(error) }];
  }
}

/**
 * A fragment of the entry's text in one form. A fragment shorter than MIN_LINE is held only as a whole word, so `ts` is not found in
 * `tests`: `word` is that test. A longer one, or a short one with a script without spaces, is held wherever it occurs, so `word` is null.
 */
interface Fragment {
  text: string;
  word: RegExp | null;
}

/**
 * The edges of a whole word: no letter or digit stands next to it, except one of a script without spaces, where words run together. Before the
 * word, a JSON escape such as `\n` ends the word too, so `\nPIN` holds `PIN`.
 */
const WORD_EDGE_BEFORE = `(?:(?<![\\p{L}\\p{N}])|(?<=\\\\[bfnrt])|(?<=${SHORT_WORD_SCRIPT.source}))`;
const WORD_EDGE_AFTER = `(?:(?![\\p{L}\\p{N}])|(?=${SHORT_WORD_SCRIPT.source}))`;

/** A fragment in one form. A short one is held as a whole word, unless it has a script without spaces: that one is held wherever it occurs. */
function fragmentOf(text: string, short: boolean): Fragment {
  if (!short || SHORT_WORD_SCRIPT.test(text)) return { text, word: null };
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { text, word: new RegExp(`${WORD_EDGE_BEFORE}${escaped}${WORD_EDGE_AFTER}`, 'u') };
}

/** True when the value holds the fragment. */
function holdsFragment(value: string, fragment: Fragment): boolean {
  return fragment.word === null ? value.includes(fragment.text) : fragment.word.test(value);
}

/**
 * The lines of the entry's body and its title that a copy can hold, each with a letter or a digit, in its own form and in its JSON-escaped
 * form. The title is checked with the body, so a short title left as a heading is named too.
 */
function fragmentsOf(text: SearchedText): Fragment[] {
  const fragments = new Map<string, Fragment>();
  for (const line of [...text.body.split('\n'), text.title]) {
    const trimmed = line.trim();
    if (!LETTER_OR_DIGIT.test(trimmed)) continue;
    const short = trimmed.length < MIN_LINE;
    for (const form of [trimmed, JSON.stringify(trimmed).slice(1, -1)]) {
      if (!fragments.has(form)) fragments.set(form, fragmentOf(form, short));
    }
  }
  return [...fragments.values()];
}

/** The lines of a text file that hold one of the fragments, by number. */
function fileTextLeft(path: string, fragments: readonly Fragment[]): LeftText[] {
  const left: LeftText[] = [];
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      const fragment = fragments.find(item => holdsFragment(line, item));
      if (fragment !== undefined) left.push({ place: `line ${index + 1}`, text: fragment.text });
    });
  return left;
}

/** The tables of a database the search reads, that hold one of the fragments, named by table. */
function databaseTextLeft(path: string, storeId: string, fragments: readonly Fragment[]): LeftText[] {
  const database = openFtsDatabaseReadOnly(path);
  try {
    const left: LeftText[] = [];
    for (const table of tablesOf(database.db).filter(item => searchesTable(storeId, item.name))) {
      const perQuery = Math.max(1, Math.floor(MAX_TERMS_PER_QUERY / table.columns.length));
      for (let start = 0; start < fragments.length; start += perQuery) {
        const group = fragments.slice(start, start + perQuery);
        if (!rowHoldsAny(database.db, table.name, table.columns, group.map(item => item.text))) continue;
        for (const fragment of group) {
          if (fragmentInTable(database.db, table, fragment)) left.push({ place: `table ${table.name}`, text: fragment.text });
        }
      }
    }
    return left;
  } finally {
    database.close();
  }
}

/** True when a row of the table holds the fragment. A short one is checked cell by cell, as a whole word. */
function fragmentInTable(db: FtsDatabase['db'], table: TableInfo, fragment: Fragment): boolean {
  if (fragment.word === null) return rowHoldsAny(db, table.name, table.columns, [fragment.text]);
  return cellHolds(db, table, fragment);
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

/** The search of a text: the whole text, and its lines of at least MIN_LINE characters, each also in its JSON-escaped form; and its words. */
function patternOf(text: SearchedText): Pattern {
  const body = text.body.trim();
  const whole = body !== '' ? body : text.title.trim();
  if (whole === '') return { needles: [], similar: null };
  const needles: Needle[] = [];
  const seen = new Set<string>();
  const add = (value: string, match: NeedleMatch): void => {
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
  return { needles, similar: similarWordsOf(text) };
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
  pattern: Pattern,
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
    const outcome = scanFile(path, size, pattern, store.id);
    if ('reason' in outcome) {
      result.unchecked.push({ storeId: store.id, path, reason: outcome.reason });
    } else if (outcome.match !== null) {
      result.copies.push({ storeId: store.id, path, match: outcome.match, rows: outcome.rows });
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

function scanFile(path: string, size: number, pattern: Pattern, storeId: string): Outcome {
  if (DATABASE_FILE.test(path)) return scanDatabase(path, pattern, storeId);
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
  const needleMatch = bestMatch(pattern.needles, needle => text.includes(needle));
  const similar = pattern.similar;
  if (needleMatch === null && similar === null) return { match: null, rows: [] };
  const lines = text.toString('utf8').split('\n');
  const rows = lineRows(lines, line =>
    needleMatch !== null ? pattern.needles.some(needle => line.includes(needle.text)) : similar !== null && isSimilarLine(line, similar),
  );
  const match = needleMatch ?? (rows.length > 0 ? 'similar' : null);
  if (match === null) return { match: null, rows: [] };
  // A gzip file has no rows the purge can change: its lines are in the archive, not in the file.
  return { match, rows: GZIP_FILE.test(path) ? [] : rows };
}

/** The lines that hold a copy, each as a row: its number from 1, and its text without the line break and a carriage return. */
function lineRows(lines: readonly string[], holds: (line: string) => boolean): CopyRow[] {
  const rows: CopyRow[] = [];
  lines.forEach((line, index) => {
    if (holds(line)) rows.push({ kind: 'line', line: index + 1, text: line.replace(/\r$/, '') });
  });
  return rows;
}

function scanDatabase(path: string, pattern: Pattern, storeId: string): Outcome {
  let database: FtsDatabase;
  try {
    database = openFtsDatabaseReadOnly(path);
  } catch (error) {
    return { reason: `database cannot be opened: ${errorMessage(error)}` };
  }
  try {
    const tables = tablesOf(database.db).filter(table => searchesTable(storeId, table.name));
    const match = matchInDatabase(database.db, tables, pattern);
    return { match, rows: match === null ? [] : rowsInDatabase(database.db, tables, pattern, match) };
  } catch (error) {
    return { reason: `database cannot be read: ${errorMessage(error)}` };
  } finally {
    database.close();
  }
}

/**
 * Looks for the needles in every column of every table: a row that holds the text is a copy. When no row holds it, the rows are read
 * for a line that keeps most of the entry's words.
 */
function matchInDatabase(db: FtsDatabase['db'], tables: readonly TableInfo[], pattern: Pattern): CopyMatch | null {
  let best: CopyMatch | null = null;
  for (const table of tables) {
    const match = matchInTable(db, table.name, table.columns, pattern.needles);
    if (match === 'exact') return match;
    if (match !== null) best = match;
  }
  if (best !== null || pattern.similar === null) return best;
  return similarInRows(db, tables, pattern.similar) ? 'similar' : null;
}

/**
 * The tables of a database with their columns. A table without columns is left out. A virtual table (such as an FTS index) is not plain, and
 * neither is a table named after one with an underscore: a virtual table keeps its index in such tables, and the purge does not change them.
 */
function tablesOf(db: FtsDatabase['db']): TableInfo[] {
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{
    name: string;
    sql: string | null;
  }>;
  const virtual = tables.filter(table => VIRTUAL_TABLE.test(table.sql ?? '')).map(table => table.name.toLowerCase());
  return tables.flatMap(table => {
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(table.name) as Array<{ name: string }>;
    if (columns.length === 0) return [];
    const lower = table.name.toLowerCase();
    const plain = !virtual.some(name => lower === name || lower.startsWith(`${name}_`));
    return [{ name: table.name, columns: columns.map(column => column.name), plain }];
  });
}

/**
 * The rows that hold the copy. A row is named by its rowid, so a table the purge cannot name by rowid, or one it does not change, has none:
 * its copy is listed without a row. The rows of a match by needle hold one of the needles; the rows of a summary hold a line like the entry.
 */
function rowsInDatabase(db: FtsDatabase['db'], tables: readonly TableInfo[], pattern: Pattern, match: CopyMatch): CopyRow[] {
  let rows: CopyRow[] = [];
  for (const table of tables) {
    if (!table.plain || !hasRowid(db, table)) continue;
    if (match !== 'similar') {
      for (const column of table.columns) rows = rows.concat(needleRowsOf(db, table.name, column, pattern.needles));
    } else if (pattern.similar !== null) {
      rows = rows.concat(similarRowsOf(db, table, pattern.similar));
    }
  }
  return rows;
}

/**
 * True when the table has a rowid the purge can name. A WITHOUT ROWID table has none, and a column named rowid takes the name, so `rowid`
 * would be that column and not the row.
 */
function hasRowid(db: FtsDatabase['db'], table: TableInfo): boolean {
  if (table.columns.some(column => column.toLowerCase() === 'rowid')) return false;
  try {
    db.prepare(`SELECT rowid FROM ${quoteName(table.name)} LIMIT 0`).all();
    return true;
  } catch (error) {
    if (/no such column/i.test(errorMessage(error))) return false;
    throw error;
  }
}

/** The rows of one column that hold one of the needles, in rowid order. Each query holds MAX_TERMS_PER_QUERY needles. */
function needleRowsOf(db: FtsDatabase['db'], table: string, column: string, needles: readonly Needle[]): CopyRow[] {
  const found = new Map<number, string>();
  for (let start = 0; start < needles.length; start += MAX_TERMS_PER_QUERY) {
    const group = needles.slice(start, start + MAX_TERMS_PER_QUERY);
    const params: Record<string, string> = {};
    group.forEach((needle, index) => {
      params[`n${index}`] = needle.text;
    });
    const where = group.map((_, index) => `instr(CAST(${quoteName(column)} AS TEXT), @n${index}) > 0`).join(' OR ');
    const select = db.prepare(`SELECT rowid AS rid, ${quoteName(column)} AS value FROM ${quoteName(table)} WHERE ${where}`);
    for (const row of select.all(params) as Array<{ rid: number; value: unknown }>) found.set(row.rid, String(row.value));
  }
  return [...found].sort(([a], [b]) => a - b).map(([rowid, text]): CopyRow => ({ kind: 'row', table, rowid, column, text }));
}

/** The rows of a table that have a column whose text has a line that keeps most of the entry's words, in rowid order. */
function similarRowsOf(db: FtsDatabase['db'], table: TableInfo, similar: SimilarWords): CopyRow[] {
  const columns = table.columns.map((column, index) => `${quoteName(column)} AS c${index}`).join(', ');
  const select = db.prepare(`SELECT rowid AS rid, ${columns} FROM ${quoteName(table.name)} ORDER BY rowid LIMIT ? OFFSET ?`);
  const rows: CopyRow[] = [];
  for (let offset = 0; ; offset += ROW_PAGE) {
    const page = select.all(ROW_PAGE, offset) as Array<Record<string, unknown>>;
    for (const row of page) {
      table.columns.forEach((column, index) => {
        const value = row[`c${index}`];
        if (typeof value === 'string' && similarInLines(value.split('\n'), similar)) {
          rows.push({ kind: 'row', table: table.name, rowid: Number(row.rid), column, text: value });
        }
      });
    }
    if (page.length < ROW_PAGE) break;
  }
  return rows;
}

/** Reads the rows of the tables a page at a time: true when a text in a row has a line that keeps most of the entry's words. */
function similarInRows(db: FtsDatabase['db'], tables: readonly TableInfo[], similar: SimilarWords): boolean {
  for (const table of tables) {
    const select = db.prepare(`SELECT ${table.columns.map(quoteName).join(', ')} FROM ${quoteName(table.name)} LIMIT ? OFFSET ?`);
    for (let offset = 0; ; offset += ROW_PAGE) {
      const rows = select.all(ROW_PAGE, offset) as Array<Record<string, unknown>>;
      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === 'string' && similarInLines(value.split('\n'), similar)) return true;
        }
      }
      if (rows.length < ROW_PAGE) break;
    }
  }
  return false;
}

/** The words of a text, lower-cased. A word shorter than MIN_WORD_LETTERS is left out, except a short word of a script that has them. */
function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const { segment, isWordLike } of WORDS.segment(text)) {
    if (isWordLike !== true) continue;
    const word = segment.toLowerCase();
    const letters = [...word].length;
    if (letters >= MIN_WORD_LETTERS || (letters >= 2 && SHORT_WORD_SCRIPT.test(word))) words.add(word);
  }
  return words;
}

/** The words a summary check needs: none when the entry has fewer than SIMILAR_MIN_WORDS, else the words and how many a line must keep. */
function similarWordsOf(text: SearchedText): SimilarWords | null {
  const words = wordsOf(`${text.title}\n${text.body}`);
  if (words.size < SIMILAR_MIN_WORDS) return null;
  return { words, need: Math.max(SIMILAR_MIN_SHARED, Math.ceil(words.size * SIMILAR_SHARE)) };
}

/** True when the line keeps at least the number of the entry's words that a possible copy needs. */
function isSimilarLine(line: string, similar: SimilarWords): boolean {
  let shared = 0;
  for (const word of wordsOf(line)) {
    if (similar.words.has(word)) shared += 1;
  }
  return shared >= similar.need;
}

/** True when one of the lines keeps at least the number of the entry's words that a possible copy needs. */
function similarInLines(lines: readonly string[], similar: SimilarWords): boolean {
  return lines.some(line => isSimilarLine(line, similar));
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

/**
 * True when a cell of the table holds the fragment as a whole word. The rows that hold its text are read a page at a time, and the read
 * stops at the first cell that holds the word.
 */
function cellHolds(db: FtsDatabase['db'], table: TableInfo, fragment: Fragment): boolean {
  const where = table.columns.map(column => `instr(CAST(${quoteName(column)} AS TEXT), @text) > 0`).join(' OR ');
  const select = db.prepare(
    `SELECT ${table.columns.map(quoteName).join(', ')} FROM ${quoteName(table.name)} WHERE ${where} LIMIT @limit OFFSET @offset`,
  );
  for (let offset = 0; ; offset += ROW_PAGE) {
    const page = select.all({ text: fragment.text, limit: ROW_PAGE, offset }) as Array<Record<string, unknown>>;
    for (const row of page) {
      for (const value of Object.values(row)) {
        if (value !== null && holdsFragment(String(value), fragment)) return true;
      }
    }
    if (page.length < ROW_PAGE) return false;
  }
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
