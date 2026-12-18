/**
 * Memory index (E03-01): a derived SQLite FTS5 database per project over wiki
 * pages, project memory notes and directives, and the notepad.
 *
 * The index is read only when OMC_MEMORY_INDEX=1. It is rebuilt when the source
 * files change (count and newest mtime), into a temporary file that then
 * replaces the old one. Nothing runs in the background, and reads never write
 * to log.md.
 */

import { createHash, randomBytes } from 'crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'fs';
import { join } from 'path';
import { getOmcRoot, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';
import { FtsUnavailableError, openFtsDatabase, type FtsDatabase } from '../../lib/fts-store.js';
import { getNotepadPath, readNotepad } from '../notepad/index.js';
import { loadProjectMemory } from '../project-memory/storage.js';
import { getWikiDir, isPageFilename, readAllPages } from './storage.js';
import type { WikiPage } from './types.js';

/** Bump when the table layout changes; a stored index with another version is rebuilt. */
export const MEMORY_INDEX_SCHEMA_VERSION = 1;

/** BM25 column weights in the order of the memory_fts columns: title, aliases, tags, content. */
const BM25_WEIGHTS = '8.0, 6.0, 4.0, 1.0';

/** Candidates read from FTS before tags, category and the final limit are applied. */
const CANDIDATE_MINIMUM = 50;

export type MemoryKind = 'wiki' | 'note' | 'directive' | 'notepad';
export type MemoryMatchMode = 'any' | 'all' | 'phrase';
export type MemoryOrigin = 'stated' | 'unknown' | 'inferred' | 'imported' | 'tool';

export interface MemoryDoc {
  /** Row key, unique within the index. */
  key: string;
  /** Public id: `wiki:<slug>`, `note:<timestamp>`, `directive:<timestamp>` or `notepad:main`. */
  id: string;
  kind: MemoryKind;
  title: string;
  aliases: string[];
  tags: string[];
  content: string;
  category: string | null;
  confidence: string | null;
  origin: MemoryOrigin;
  sha256: string;
  path: string;
  lineStart: number;
  updatedAt: number;
}

export interface MemoryWikiMatch {
  doc: MemoryDoc;
  score: number;
  snippet: string;
}

export interface MemoryWikiOptions {
  mode?: MemoryMatchMode;
  tags?: string[];
  category?: string;
  limit: number;
}

let warnedUnavailable = false;

/** True when the switch OMC_MEMORY_INDEX=1 is set. */
export function memoryIndexEnabled(): boolean {
  return process.env.OMC_MEMORY_INDEX === '1';
}

/** Path of the derived database for a project root. */
export function memoryIndexPath(root: string): string {
  return join(getOmcRoot(root), 'state', 'index', 'memory.db');
}

/**
 * Fold text for indexing and matching: lowercase, diacritics removed, `ł` mapped to `l`.
 * Combining marks are dropped, so the result is the folded text without offsets.
 */
export function foldText(text: string): string {
  return foldWithOffsets(text).folded;
}

/**
 * Fold text and report, for each folded character, the UTF-16 index of the
 * original character it came from. Used to map a hit back to the original text.
 */
export function foldWithOffsets(text: string): { folded: string; starts: number[] } {
  let folded = '';
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const piece = text[i].toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l');
    for (let j = 0; j < piece.length; j++) {
      folded += piece[j];
      starts.push(i);
    }
  }
  return { folded, starts };
}

/** Letter and digit runs of folded text. */
export function tokensOf(folded: string): string[] {
  return folded.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Number of lines before the content of a page, counting the frontmatter block. */
function frontmatterLineCount(text: string): number {
  const block = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  if (!block) return 0;
  return block[0].split('\n').length - 1;
}

function wikiDoc(dir: string, page: WikiPage): MemoryDoc {
  const slug = page.filename.replace(/\.md$/, '');
  const path = join(dir, page.filename);
  const bytes = readFileSync(path);
  const fm = page.frontmatter;
  return {
    key: `wiki:${slug}`,
    id: `wiki:${slug}`,
    kind: 'wiki',
    title: fm.title,
    aliases: fm.aliases ?? [],
    tags: fm.tags,
    content: page.content,
    category: fm.category,
    confidence: fm.confidence,
    origin: fm.tags.includes('auto-captured') ? 'unknown' : 'stated',
    sha256: sha256Hex(bytes),
    path,
    lineStart: frontmatterLineCount(bytes.toString('utf-8')) + 1,
    updatedAt: Date.parse(fm.updated) || statSync(path).mtimeMs,
  };
}

function notepadDoc(root: string): MemoryDoc[] {
  const text = readNotepad(root);
  if (text === null) return [];
  const path = getNotepadPath(root);
  return [{
    key: 'notepad:main',
    id: 'notepad:main',
    kind: 'notepad',
    title: 'Notepad',
    aliases: [],
    tags: [],
    content: text,
    category: null,
    confidence: null,
    origin: 'stated',
    sha256: sha256Hex(text),
    path,
    lineStart: 1,
    updatedAt: statSync(path).mtimeMs,
  }];
}

/** Notes and directives of the project memory file. */
async function projectMemoryDocs(root: string): Promise<MemoryDoc[]> {
  const memory = await loadProjectMemory(root);
  if (!memory) return [];
  const path = getWorktreeProjectMemoryPath(root);
  const docs: MemoryDoc[] = [];
  memory.customNotes.forEach((note, index) => {
    docs.push({
      key: `note:${note.timestamp}:${index}`,
      id: `note:${note.timestamp}`,
      kind: 'note',
      title: note.category,
      aliases: [],
      tags: [note.category],
      content: note.content,
      category: note.category,
      confidence: null,
      origin: note.source === 'learned' ? 'inferred' : 'stated',
      sha256: sha256Hex(JSON.stringify(note)),
      path,
      lineStart: 1,
      updatedAt: note.timestamp,
    });
  });
  memory.userDirectives.forEach((directive, index) => {
    docs.push({
      key: `directive:${directive.timestamp}:${index}`,
      id: `directive:${directive.timestamp}`,
      kind: 'directive',
      title: directive.directive,
      aliases: [],
      tags: [],
      content: `${directive.directive}\n${directive.context}`,
      category: null,
      confidence: null,
      origin: directive.source === 'inferred' ? 'inferred' : 'stated',
      sha256: sha256Hex(JSON.stringify(directive)),
      path,
      lineStart: 1,
      updatedAt: directive.timestamp,
    });
  });
  return docs;
}

/** Every document the index holds for a project root. */
export async function collectMemoryDocs(root: string): Promise<MemoryDoc[]> {
  const wikiDir = getWikiDir(root);
  const wiki = readAllPages(root).map(page => wikiDoc(wikiDir, page));
  return [...wiki, ...(await projectMemoryDocs(root)), ...notepadDoc(root)];
}

/** Files whose change makes the index stale. */
function sourceFiles(root: string): string[] {
  const wikiDir = getWikiDir(root);
  const wikiFiles = existsSync(wikiDir)
    ? readdirSync(wikiDir).filter(isPageFilename).map(name => join(wikiDir, name))
    : [];
  return [...wikiFiles, getWorktreeProjectMemoryPath(root), getNotepadPath(root)].filter(file => existsSync(file));
}

/** Count of source files and newest mtime, so both removals and edits change it. */
function fingerprintOf(root: string): string {
  const files = sourceFiles(root);
  const newest = files.reduce((max, file) => Math.max(max, statSync(file).mtimeMs), 0);
  return `${files.length}:${newest}`;
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS documents (
     key TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
     aliases TEXT NOT NULL, tags TEXT NOT NULL, content TEXT NOT NULL,
     category TEXT, confidence TEXT, origin TEXT NOT NULL, sha256 TEXT NOT NULL,
     path TEXT NOT NULL, line_start INTEGER NOT NULL, updated_at REAL NOT NULL
   )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
     title, aliases, tags, content, doc_key UNINDEXED, tokenize = 'unicode61'
   )`,
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
];

interface IndexState {
  version: number;
  fingerprint: string | null;
}

function readState(dbPath: string): IndexState | null {
  if (!existsSync(dbPath)) return null;
  const store = openFtsDatabase(dbPath);
  try {
    const version = Number(store.db.pragma('user_version', { simple: true }));
    const row = store.db.prepare("SELECT value FROM meta WHERE key = 'fingerprint'").get() as
      | { value: string }
      | undefined;
    return { version, fingerprint: row?.value ?? null };
  } catch {
    return null;
  } finally {
    store.close();
  }
}

function insertDocs(db: FtsDatabase['db'], docs: MemoryDoc[]): void {
  const insertDoc = db.prepare(`INSERT INTO documents
    (key, id, kind, title, aliases, tags, content, category, confidence, origin, sha256, path, line_start, updated_at)
    VALUES (@key, @id, @kind, @title, @aliases, @tags, @content, @category, @confidence, @origin, @sha256, @path, @lineStart, @updatedAt)`);
  const insertFts = db.prepare(
    'INSERT INTO memory_fts (title, aliases, tags, content, doc_key) VALUES (?, ?, ?, ?, ?)',
  );
  const write = db.transaction((rows: MemoryDoc[]) => {
    for (const doc of rows) {
      insertDoc.run({
        key: doc.key,
        id: doc.id,
        kind: doc.kind,
        title: doc.title,
        aliases: JSON.stringify(doc.aliases),
        tags: JSON.stringify(doc.tags),
        content: doc.content,
        category: doc.category,
        confidence: doc.confidence,
        origin: doc.origin,
        sha256: doc.sha256,
        path: doc.path,
        lineStart: doc.lineStart,
        updatedAt: doc.updatedAt,
      });
      insertFts.run(
        foldText(doc.title),
        foldText(doc.aliases.join(' ')),
        foldText(doc.tags.join(' ')),
        foldText(doc.content),
        doc.key,
      );
    }
  });
  write(docs);
}

/**
 * Build the index into a temporary file and move it over the old one.
 * A same-version index is copied first, so its vector cache survives a rebuild.
 */
async function buildIndex(root: string, fingerprint: string, force: boolean): Promise<void> {
  const dbPath = memoryIndexPath(root);
  const docs = await collectMemoryDocs(root);
  const previous = force ? null : readState(dbPath);
  const tmp = `${dbPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  if (previous && previous.version === MEMORY_INDEX_SCHEMA_VERSION) copyFileSync(dbPath, tmp);
  const store = openFtsDatabase(tmp);
  try {
    const db = store.db;
    if (!previous || previous.version !== MEMORY_INDEX_SCHEMA_VERSION) {
      db.exec('DROP TABLE IF EXISTS documents; DROP TABLE IF EXISTS memory_fts; DROP TABLE IF EXISTS meta;');
    } else {
      db.exec('DROP TABLE IF EXISTS documents; DROP TABLE IF EXISTS memory_fts;');
    }
    for (const statement of SCHEMA_STATEMENTS) db.exec(statement);
    insertDocs(db, docs);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('fingerprint', ?)").run(fingerprint);
    db.pragma(`user_version = ${MEMORY_INDEX_SCHEMA_VERSION}`);
  } catch (error) {
    store.close();
    rmSync(tmp, { force: true });
    throw error;
  }
  store.close();
  renameSync(tmp, dbPath);
}

/**
 * Open the index for a root, rebuilding it first when the sources changed or
 * `force` is set. Throws FtsUnavailableError when better-sqlite3 or FTS5 is missing.
 */
export async function openMemoryIndex(root: string, options: { force?: boolean } = {}): Promise<FtsDatabase> {
  const dbPath = memoryIndexPath(root);
  const fingerprint = fingerprintOf(root);
  if (!options.force) {
    const state = readState(dbPath);
    if (state && state.version === MEMORY_INDEX_SCHEMA_VERSION && state.fingerprint === fingerprint) {
      return openFtsDatabase(dbPath);
    }
  }
  await buildIndex(root, fingerprint, options.force === true);
  return openFtsDatabase(dbPath);
}

/** FTS MATCH expression for folded query tokens. Tokens are letters and digits, so quoting is safe. */
export function matchExpression(tokens: string[], mode: MemoryMatchMode): string | null {
  if (tokens.length === 0) return null;
  if (mode === 'phrase') return `"${tokens.join(' ')}"`;
  const quoted = tokens.map(token => `"${token}"`);
  return mode === 'all' ? quoted.join(' ') : quoted.join(' OR ');
}

interface DocumentRow {
  key: string;
  id: string;
  kind: MemoryKind;
  title: string;
  aliases: string;
  tags: string;
  content: string;
  category: string | null;
  confidence: string | null;
  origin: MemoryOrigin;
  sha256: string;
  path: string;
  line_start: number;
  updated_at: number;
}

function docFromRow(row: DocumentRow): MemoryDoc {
  return {
    key: row.key,
    id: row.id,
    kind: row.kind,
    title: row.title,
    aliases: JSON.parse(row.aliases) as string[],
    tags: JSON.parse(row.tags) as string[],
    content: row.content,
    category: row.category,
    confidence: row.confidence,
    origin: row.origin,
    sha256: row.sha256,
    path: row.path,
    lineStart: row.line_start,
    updatedAt: row.updated_at,
  };
}

/** The first non-empty line of a document, shortened to 120 characters. */
function firstLine(content: string): string {
  const line = content.split('\n').find(l => l.trim().length > 0)?.trim() ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

/**
 * Search wiki pages through the index. Returns null when the index cannot be
 * used (no better-sqlite3 binding or no FTS5); the caller then keeps the
 * keyword search and the one-line warning is printed once per process.
 */
export async function searchMemoryWiki(
  root: string,
  queryText: string,
  options: MemoryWikiOptions,
): Promise<MemoryWikiMatch[] | null> {
  let store: FtsDatabase;
  try {
    store = await openMemoryIndex(root);
  } catch (error) {
    if (error instanceof FtsUnavailableError) {
      if (!warnedUnavailable) {
        warnedUnavailable = true;
        console.warn(`[omc] memory index unavailable, using keyword search: ${error.message}`);
      }
      return null;
    }
    throw error;
  }
  try {
    const match = matchExpression(tokensOf(foldText(queryText)), options.mode ?? 'any');
    if (match === null) return [];
    const rows = store.db.prepare(`
      SELECT d.*, -bm25(memory_fts, ${BM25_WEIGHTS}) AS relevance
      FROM memory_fts JOIN documents d ON d.key = memory_fts.doc_key
      WHERE memory_fts MATCH ? AND d.kind = 'wiki'
      ORDER BY relevance DESC
      LIMIT ?
    `).all(match, Math.max(options.limit * 5, CANDIDATE_MINIMUM)) as Array<DocumentRow & { relevance: number }>;

    const matches: MemoryWikiMatch[] = [];
    for (const row of rows) {
      const doc = docFromRow(row);
      if (options.category && doc.category !== options.category) continue;
      if (options.tags && options.tags.length > 0 && !options.tags.some(tag => doc.tags.includes(tag))) continue;
      matches.push({ doc, score: row.relevance, snippet: firstLine(doc.content) });
      if (matches.length === options.limit) break;
    }
    return matches;
  } finally {
    store.close();
  }
}
