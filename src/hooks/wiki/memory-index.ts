/**
 * Memory index: a derived SQLite FTS5 database per project over wiki
 * pages, project memory notes and directives, the notepad and, under OMC_MEMORY=1, the Claude Code notes. A trigram table
 * holds the same text for inflections and typos. Hits are admitted and ordered by memory-rank.ts; with OMC_EMBED_URL set,
 * vectors only order them. An off-record session (docs/JEV.md) uses keyword search only:
 * it sends no text to the embedding provider.
 *
 * The index is read only when the index switch is on (memorySwitch('index'): OMC_MEMORY_INDEX=1, or OMC_MEMORY=1 with it unset).
 * There is one index per project (its own pages, notes and notepad) and one for the global library. A search reads the
 * indexes of the scopes it asks for and ranks their documents together. A changed source updates its index in place, in one
 * transaction. Vectors are filled under a separate lock, outside that transaction, on every open, so a missing vector is retried. Nothing runs in the background, and reads
 * never write to log.md.
 */

import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { acquireFileLock, acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import { legacyProjectMemoryPath, resolveMemoryLocation } from '../../lib/memory-location.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { nativeMemoryDir } from '../../../scripts/lib/native-memory-dir.mjs';
import { sqliteErrorCode } from '../../../scripts/lib/sqlite-engine.mjs';
import { getGlobalWikiDir } from '../../utils/paths.js';
import { FtsUnavailableError, openFtsDatabase, openFtsDatabaseReadOnly, type FtsDatabase } from '../../lib/fts-store.js';
import {
  embedTexts,
  isRejectedInput,
  readEmbedConfig,
  type EmbedConfig,
} from '../../lib/embed-client.js';
import type { MemoryEgress } from '../../../scripts/lib/memory-egress.mjs';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';
import { getNotepadPath } from '../notepad/index.js';
import { resolveMemoryUtilityRoot } from '../project-memory/root.js';
import { getMemoryPath, loadProjectMemory, readableMemoryPath } from '../project-memory/storage.js';
import { isMovedText, isServedByPage } from '../project-memory/types.js';
import { listEntries } from '../../features/memory/entries.js';
import { readModelThreshold } from '../../features/memory/calibration-store.js';
import { readNativeMemoryEntries } from '../../features/memory/native-source.js';
import { historyEnabled } from './history.js';
import {
  type MemoryRankCandidate,
  type MemoryRankKind,
  type MemoryRankReason,
  queryWordsOf,
  rankMemory,
  searchedTagsOf,
} from './memory-rank.js';
import { insertTrigrams, searchTrigrams, type TrigramDoc } from './memory-trigram.js';
import { getWikiDir, isActivePage, isPageFilename, parseFrontmatter, readAllPages } from './storage.js';
import { utilityEnabled } from '../../lib/memory-utility/observations.js';
import { utilityEffects } from '../../lib/memory-utility/projection.js';
import type { WikiOrigin, WikiPage } from './types.js';

/**
 * Bump when the table layout, the search tokens or a stored value changes; a stored index with another version is rebuilt.
 * Changing which tag words are searched does not bump it: an index that still holds the words of type tags finds no hit by them,
 * because memory-rank.ts drops those tags from the words of an entry.
 */
export const MEMORY_INDEX_SCHEMA_VERSION = 12;

/**
 * BM25 column weights in the order of the memory_fts columns: title, aliases, tags, content.
 * Title 8, aliases 6 and content 1 follow openclaw docs/plugins/knowledge/retrieval.md (MIT);
 * the tags weight 4 is this module's addition, as the current keyword scan also counts tags.
 */
const BM25_WEIGHTS = '8.0, 6.0, 4.0, 1.0';

/** Documents read from the word and trigram indexes before memory-rank.ts admits and orders them. */
const CANDIDATE_MINIMUM = 50;

/** Texts per embedding request while the index is built. */
const EMBED_BATCH = 32;

/**
 * Meta key holding the vector size the endpoint answered with when it differs from the stored one. Vector search
 * stays paused until a forced rebuild drops the meta table, so the endpoint is not called again for each search.
 */
const DIM_PAUSED_KEY = 'embed_dim_paused';

/** Preview window: at most this many characters, with this many of them before the hit. */
const PREVIEW_CHARS = 500;
const PREVIEW_BEFORE = 200;
/** Citation snippet length from the hit. */
const SNIPPET_CHARS = 480;

/** MMR trade-off: 1 is pure relevance, 0 is pure diversity. */
const MMR_LAMBDA = 0.7;

/** Default weight of each origin (table: oh-my-pi docs/mnemosyne-memory-backend.md, MIT); OMC_MEMORY_WEIGHT_<ORIGIN> overrides it. */
const DEFAULT_ORIGIN_WEIGHTS: Record<MemoryOrigin, number> = {
  stated: 1.0,
  unknown: 0.8,
  inferred: 0.7,
  imported: 0.6,
  tool: 0.5,
};

/** `native`: a note of the Claude Code memory, indexed only under OMC_MEMORY=1. */
export type MemoryKind = 'wiki' | 'note' | 'directive' | 'notepad' | 'native';
export type MemoryMatchMode = 'any' | 'all' | 'phrase';
export type MemoryOrigin = 'stated' | 'unknown' | 'inferred' | 'imported' | 'tool';
/** `project` is this repository's memory; `global` is the read-only library shared by all projects. */
export type MemoryScope = 'project' | 'global';

export interface MemoryDoc {
  /** Row key, unique within the index. */
  key: string;
  /** Public id: `wiki:<slug>`, `global:<slug>`, `note:<timestamp>`, `directive:<timestamp>` or `notepad:main`; a repeated timestamp adds `:<index>`. */
  id: string;
  kind: MemoryKind;
  scope: MemoryScope;
  title: string;
  aliases: string[];
  tags: string[];
  content: string;
  category: string | null;
  confidence: string | null;
  origin: MemoryOrigin;
  sha256: string;
  path: string;
  /** First line of the content in the file, or of the entry for a note or directive. */
  lineStart: number;
  /** Last line of a note or directive entry in the project memory file; null when the content lines map onto the file from lineStart. */
  lineEnd: number | null;
  updatedAt: number;
  /** Epoch milliseconds after which a directive no longer applies; null when it never expires. */
  expiresAt: number | null;
  /** Files, issue numbers or components the entry is about (wiki `about`), matched exactly; none for other kinds. */
  about?: string[];
  /** First day the content holds, YYYY-MM-DD (wiki `valid_from`); null when not stated. */
  validFrom?: string | null;
  /** Day the content stops holding, YYYY-MM-DD (wiki `valid_until`); null when not stated. */
  validUntil?: string | null;
}

/** A window of the content around the first hit, at most 500 characters. */
export interface MemoryPreview {
  text: string;
  truncated: boolean;
  fullLength: number;
}

/** Where a hit is: the file, its lines, the snippet from the hit and the file's sha256. */
export interface MemoryCitation {
  path: string;
  line_start: number;
  line_end: number;
  /** Character offset of the snippet in the page content. */
  offset: number;
  snippet: string;
  sha256: string;
}

export interface MemoryWikiMatch {
  doc: MemoryDoc;
  /** Order score: the memory-rank.ts score, with the origin weight and the utility factor. */
  score: number;
  /** Vector similarity of the query to the page, when the query vector was computed. memory-rank.ts ranks with it. */
  meaning?: number;
  /** Multiplier of the score from the memory utility (OMC_MEMORY_UTILITY=1); 1 when no utility factor applies. */
  factor?: number;
  /** The query words and trigram fragments that admitted the document, from memory-rank.ts. */
  reasons: MemoryRankReason;
  preview: MemoryPreview;
  citation: MemoryCitation;
}

export interface MemoryWikiOptions {
  mode?: MemoryMatchMode;
  tags?: string[];
  category?: string;
  /** Kinds to search; wiki pages only when omitted. */
  kinds?: MemoryKind[];
  /** The memory switch of the ranking (see MemoryRankQuery.memory). Default: the switch of the process environment. */
  memory?: boolean;
  /** Scopes to search; read from OMC_MEMORY_SCOPE when omitted. */
  scopes?: MemoryScope[];
  /** Cancels index builds, vector filling and query embedding when the caller gives up. */
  signal?: AbortSignal;
  /**
   * No request to the vector service: no query embedding, and no vector filling when the index is built. The search makes no
   * network request at all.
   */
  localOnly?: boolean;
  /**
   * Builds, refreshes and writes nothing. The index on disk is searched as it is; with no index the result is empty.
   */
  readOnly?: boolean;
  /**
   * The egress of the search (memoryEgress in lib/external-policy). Without it no vector is requested. Under a forbidden egress
   * no remote embedding endpoint is called; a literal loopback endpoint still is.
   */
  egress?: MemoryEgress;
  /** The clock of the search, in epoch milliseconds: the age of notes and the expiry of directives are read at this time. Default: now. */
  now?: number;
  /** Only documents whose `about` holds one of these values, matched exactly. */
  about?: string[];
  /**
   * Raises the vector similarity an entry needs to be a hit without a word match. It can only raise the threshold the model was
   * calibrated with (see readModelThreshold): with no calibrated threshold, a vector alone never makes a hit.
   */
  meaningMin?: number;
  /**
   * The query vector, embedded once by the caller for every search of one call (see sharedQueryVector). Without it the search embeds the
   * query itself.
   */
  queryVector?: () => Promise<Float32Array | null>;
  limit: number;
  /**
   * Masks the page text before the preview window and the citation are cut out of it, so a secret that the cut would
   * split is masked whole. Without it the stored text is used as it is.
   */
  mask?: (text: string) => string;
}

export interface MemoryWikiSearch {
  matches: MemoryWikiMatch[];
  /** Documents that pass the search filter (kinds, scopes, category, tags, expiry) before the keyword match. */
  searched: number;
  /** True when the endpoint or the model no longer matches the stored vectors; run `omc memory index --force`. */
  vectorPaused: boolean;
  /** The vector similarity an entry needed to be a hit without a word match, or null when the model has no calibrated threshold. */
  meaningMin: number | null;
  /** True when the query vector was asked for and the endpoint failed: the hits are keyword hits only. Absent otherwise. */
  queryVectorFailed?: true;
  /** The scopes asked for that did not answer (the index could not be opened, built or read), so their hits are missing. Absent when every scope answered. */
  unanswered?: MemoryScope[];
}

/** Vector state of the index, for `omc memory status`. */
export interface MemoryVectorState {
  /**
   * `off` when OMC_EMBED_URL is unset; `unavailable` when the index file cannot be opened (no better-sqlite3 or
   * FTS5); otherwise `ok`, `paused` (model or dimension differs) or `empty` (no index yet).
   */
  state: 'off' | 'ok' | 'paused' | 'empty' | 'unavailable';
  model: string | null;
  configuredModel: string | null;
}

export function memoryVectorState(root: string, egress?: MemoryEgress): MemoryVectorState {
  return vectorStateAt(memoryIndexPath(root), egress);
}

/** Vector state of the library's index, for `omc memory status`. */
export function libraryVectorState(egress?: MemoryEgress): MemoryVectorState {
  return vectorStateAt(globalIndexPath(), egress);
}

function vectorStateAt(dbPath: string, egress: MemoryEgress | undefined): MemoryVectorState {
  const config = configuredEmbedding(egress);
  if (!config) return { state: 'off', model: null, configuredModel: null };
  if (!existsSync(dbPath)) return { state: 'empty', model: null, configuredModel: config.model };
  let store: FtsDatabase;
  try {
    store = openIndexDatabaseReadOnly(dbPath);
  } catch (error) {
    if (error instanceof FtsUnavailableError) return { state: 'unavailable', model: null, configuredModel: config.model };
    // A file that is not a database is reported as empty; the next search rebuilds it.
    return { state: 'empty', model: null, configuredModel: config.model };
  }
  try {
    let stored: string | null;
    let dimensionPaused: string | null;
    try {
      stored = metaValue(store.db, 'embed_model');
      dimensionPaused = metaValue(store.db, DIM_PAUSED_KEY);
    } catch {
      // A file without the meta table is reported as empty, as a file that is not a database is.
      return { state: 'empty', model: null, configuredModel: config.model };
    }
    if (stored === null) return { state: 'empty', model: null, configuredModel: config.model };
    return {
      state: stored === config.model && dimensionPaused === null ? 'ok' : 'paused',
      model: stored,
      configuredModel: config.model,
    };
  } finally {
    store.close();
  }
}

/**
 * Whether better-sqlite3 loads and the FTS5 extension is compiled in, with the
 * reason when not. Opens a probe file under the index directory and removes it;
 * the directory is removed too when the probe created it and nothing else is in it.
 */
export function memoryIndexProbe(root: string): { ok: true } | { ok: false; reason: string } {
  const indexDir = join(memoryOmcRoot(root), 'state', 'index');
  const probePath = join(indexDir, '.probe.db');
  const created = !existsSync(indexDir);
  try {
    openFtsDatabase(probePath).close();
    return { ok: true };
  } catch (error) {
    if (error instanceof FtsUnavailableError) return { ok: false, reason: error.message };
    throw error;
  } finally {
    for (const path of [probePath, `${probePath}-wal`, `${probePath}-shm`]) rmSync(path, { force: true });
    if (created) {
      // rmdir refuses a directory that still holds a file, such as a memory.db another process created meanwhile.
      try {
        rmdirSync(indexDir);
      } catch {
        // Not empty, or already gone.
      }
    }
  }
}

const warnedKeys = new Set<string>();

/** Print a warning once per process under a key. */
function warnOnce(key: string, message: string): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(message);
}

/** True when the index switch is on: OMC_MEMORY_INDEX=1, or OMC_MEMORY=1 while OMC_MEMORY_INDEX is unset. */
export function memoryIndexEnabled(): boolean {
  return memorySwitch('index', process.env);
}

/**
 * Scopes searched, from OMC_MEMORY_SCOPE: `project` (default), `global`, or
 * `project-tagged` (the project plus the global library). An unknown value warns
 * once and falls back to `project`.
 */
export function memoryScopes(): MemoryScope[] {
  const raw = process.env.OMC_MEMORY_SCOPE?.trim();
  if (!raw || raw === 'project') return ['project'];
  if (raw === 'global') return ['global'];
  if (raw === 'project-tagged') return ['project', 'global'];
  warnOnce('scope', `[omc] ignoring OMC_MEMORY_SCOPE=${raw}: use project, global or project-tagged`);
  return ['project'];
}

/** The read-only global library: `$OMC_HOME/global-memory/wiki`, or `~/.omc/global-memory/wiki` without OMC_HOME. */
export function globalWikiDir(): string {
  return getGlobalWikiDir();
}

/**
 * The .omc directory that holds the memory of root: the memory location under OMC_MEMORY=1, as the wiki uses (wikiOmcRoot in
 * storage.ts), and getOmcRoot otherwise. A directory with no memory location throws under OMC_MEMORY=1.
 */
function memoryOmcRoot(root: string): string {
  if (!memorySwitch('memory', process.env)) return getOmcRoot(root);
  const location = resolveMemoryLocation(root, process.env);
  if (!location.ok) throw new Error(`Memory location refused: ${location.reason}`);
  return location.omcRoot;
}

/** Path of the derived database for a project root. */
export function memoryIndexPath(root: string): string {
  return join(memoryOmcRoot(root), 'state', 'index', 'memory.db');
}

/** Directory of the library's index: the state folder of the global library, beside its pages. */
export function globalIndexDir(): string {
  return join(dirname(globalWikiDir()), 'state', 'index');
}

/** Path of the library's index. The schema version is in the name, so two OMC versions never share a file. */
export function globalIndexPath(): string {
  return join(globalIndexDir(), `memory.db.v${MEMORY_INDEX_SCHEMA_VERSION}`);
}

/**
 * A Latin, Greek, Cyrillic, Arabic or Hebrew letter with the combining marks after it: foldText removes the marks, the
 * diacritics (Arabic hamza and madda included).
 */
const DIACRITICS = /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}])\p{M}+/gu;

/**
 * Fold text for indexing and matching: lowercase, `ł` mapped to `l`, and the diacritics of Latin, Greek, Cyrillic, Arabic
 * and Hebrew letters removed (NFD first). Marks of other scripts (Devanagari vowel signs, Thai tone marks, Tamil vowel signs)
 * are part of their word and stay.
 */
export function foldText(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(DIACRITICS, '$1').replace(/ł/g, 'l');
}

/** A CJK ideograph, kana or Hangul syllable: the ranges query.ts tokenize splits into bigrams. */
const CJK_RUN = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;
/** A run of CJK characters, or a run of letters, marks and digits that holds no CJK character. */
const TOKEN_RUN = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+|(?:(?![\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])[\p{L}\p{M}\p{N}])+/gu;
/** A word of a run with no CJK character: a letter or digit, then letters, marks and digits. */
const WORD_TOKEN = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

/**
 * Search tokens of raw text with the UTF-16 index where each starts. A letter and digit run is folded. A CJK run
 * gives, for each character, the character and then the bigram that starts at it. A query for any substring of
 * the run yields the same tokens in the same order, so phrase queries match too.
 */
function tokenSpans(text: string): Array<{ token: string; start: number }> {
  const spans: Array<{ token: string; start: number }> = [];
  for (const match of text.matchAll(TOKEN_RUN)) {
    const run = match[0];
    const start = match.index ?? 0;
    if (CJK_RUN.test(run)) {
      for (let i = 0; i < run.length; i++) {
        spans.push({ token: run[i], start: start + i });
        if (i + 1 < run.length) spans.push({ token: run.slice(i, i + 2), start: start + i });
      }
    } else {
      for (const token of foldText(run).match(WORD_TOKEN) ?? []) spans.push({ token, start });
    }
  }
  return spans;
}

/** Search tokens of raw text, in order. The index and the queries both use these tokens. */
export function tokensOf(text: string): string[] {
  return tokenSpans(text).map(span => span.token);
}

/** Index text of one field: its search tokens joined by spaces, so the FTS tokenizer keeps each apart. */
function ftsTextOf(text: string): string {
  return tokensOf(text).join(' ');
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

/** Index origin of each wiki page origin: an agent's page is inferred, an import is imported, the owner's and the team's are stated. */
const WIKI_ORIGIN: Record<WikiOrigin, MemoryOrigin> = {
  owner: 'stated',
  team: 'stated',
  agent: 'inferred',
  imported: 'imported',
};

/**
 * Index origin of a wiki page: its `origin` field when it has one, else `imported` for a page with the imported tag (the importers
 * write no origin field), else `unknown` for an auto-captured page, else `stated`.
 */
export function wikiOriginOf(fm: WikiPage['frontmatter']): MemoryOrigin {
  if (fm.origin) return WIKI_ORIGIN[fm.origin];
  if (fm.tags.includes('imported')) return 'imported';
  return fm.tags.includes('auto-captured') ? 'unknown' : 'stated';
}

function wikiDoc(dir: string, page: WikiPage, scope: MemoryScope): MemoryDoc {
  const slug = page.filename.replace(/\.md$/, '');
  const path = join(dir, page.filename);
  const bytes = readFileSync(path);
  const fm = page.frontmatter;
  const id = `${scope === 'global' ? 'global' : 'wiki'}:${slug}`;
  return {
    key: id,
    id,
    kind: 'wiki',
    scope,
    title: fm.title,
    aliases: fm.aliases ?? [],
    tags: fm.tags,
    content: page.content,
    category: fm.category,
    confidence: fm.confidence,
    origin: wikiOriginOf(fm),
    sha256: sha256Hex(bytes),
    path,
    lineStart: frontmatterLineCount(bytes.toString('utf-8')) + 1,
    lineEnd: null,
    updatedAt: Date.parse(fm.updated) || statSync(path).mtimeMs,
    expiresAt: null,
    about: fm.about ?? [],
    validFrom: dayOf(fm.valid_from),
    validUntil: dayOf(fm.valid_until),
  };
}

/** The YYYY-MM-DD day at the start of a stored date, or null when it has none. */
function dayOf(value: string | undefined): string | null {
  return value === undefined ? null : (/^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] ?? null);
}

function notepadDoc(root: string): MemoryDoc[] {
  const path = getNotepadPath(root);
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return [];
  }
  return [{
    key: 'notepad:main',
    id: 'notepad:main',
    kind: 'notepad',
    scope: 'project',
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
    lineEnd: null,
    updatedAt: statSync(path).mtimeMs,
    expiresAt: null,
  }];
}

/**
 * First and last line of each entry of a top-level array in the project memory file. The file is written as
 * JSON.stringify(memory, null, 2), so an entry starts at indentation 4 and its later lines carry 4 more spaces.
 * An entry not found in that form is cited at line 1. A file saved with CRLF line endings is searched as LF: JSON reads both
 * the same way, and the line numbers do not change.
 */
function entryLines(text: string, key: string, entries: readonly unknown[]): Array<{ start: number; end: number }> {
  const lf = text.replace(/\r\n/g, '\n');
  let cursor = lf.indexOf(`"${key}": [`);
  return entries.map((entry) => {
    const block = JSON.stringify(entry, null, 2).split('\n').join('\n    ');
    const at = cursor < 0 ? -1 : lf.indexOf(block, cursor);
    if (at < 0) return { start: 1, end: 1 };
    cursor = at + block.length;
    const start = lf.slice(0, at).split('\n').length;
    return { start, end: start + block.split('\n').length - 1 };
  });
}

/**
 * Public id of a note or directive entry: `<kind>:<timestamp>`; a later entry with the same timestamp gets `:<index>`.
 */
export function publicMemoryItemId(seenIds: Set<string>, kind: 'note' | 'directive', timestamp: number, index: number): string {
  const plain = `${kind}:${timestamp}`;
  const id = seenIds.has(plain) ? `${plain}:${index}` : plain;
  seenIds.add(plain);
  seenIds.add(id);
  return id;
}

/** Notes and directives of the project memory file. */
async function projectMemoryDocs(root: string): Promise<MemoryDoc[]> {
  if (!projectMemoryIsOwn(root)) return [];
  const memory = await loadProjectMemory(root);
  if (!memory) return [];
  const path = readableMemoryPath(root);
  const bytes = readFileSync(path);
  const fileSha = sha256Hex(bytes);
  const text = bytes.toString('utf-8');
  const noteLines = entryLines(text, 'customNotes', memory.customNotes);
  const directiveLines = entryLines(text, 'userDirectives', memory.userDirectives);
  const docs: MemoryDoc[] = [];
  const seenIds = new Set<string>();
  // An entry without a timestamp takes the modification time of the file; one without text is skipped.
  const mtime = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  memory.customNotes.forEach((note, index) => {
    if (typeof note.content !== 'string') {
      warnOnce(`project-memory-note:${index}`, `[omc] project memory note ${index} has no text and is skipped`);
      return;
    }
    // A note moved to a wiki page by omc memory consolidate is indexed through the page while that page serves it (isServedByPage).
    // Without OMC_MEMORY=1 it is left out while its text is the one moved, as before.
    if (memorySwitch('memory', process.env) ? isServedByPage(root, note) : isMovedText(note)) return;
    const timestamp = typeof note.timestamp === 'number' ? note.timestamp : mtime;
    const category = typeof note.category === 'string' && note.category !== '' ? note.category : 'uncategorized';
    docs.push({
      key: `note:${timestamp}:${index}`,
      id: publicMemoryItemId(seenIds, 'note', timestamp, index),
      kind: 'note',
      scope: 'project',
      title: category,
      aliases: [],
      tags: [category],
      content: note.content,
      category,
      confidence: null,
      origin: note.source === 'learned' ? 'inferred' : 'stated',
      sha256: fileSha,
      path,
      lineStart: noteLines[index].start,
      lineEnd: noteLines[index].end,
      updatedAt: timestamp,
      expiresAt: null,
    });
  });
  memory.userDirectives.forEach((directive, index) => {
    if (typeof directive.directive !== 'string') {
      warnOnce(`project-memory-directive:${index}`, `[omc] project memory directive ${index} has no text and is skipped`);
      return;
    }
    const context = typeof directive.context === 'string' ? directive.context : '';
    const timestamp = typeof directive.timestamp === 'number' ? directive.timestamp : mtime;
    docs.push({
      key: `directive:${timestamp}:${index}`,
      id: publicMemoryItemId(seenIds, 'directive', timestamp, index),
      kind: 'directive',
      scope: 'project',
      title: directive.directive,
      aliases: [],
      tags: [],
      content: `${directive.directive}\n${context}`,
      category: null,
      confidence: null,
      origin: directive.source === 'inferred' ? 'inferred' : 'stated',
      sha256: fileSha,
      path,
      lineStart: directiveLines[index].start,
      lineEnd: directiveLines[index].end,
      updatedAt: timestamp,
      expiresAt: directive.expiresAt ?? null,
    });
  });
  return docs;
}

/** The documents of a project's own memory: what the project index holds. */
async function projectIndexDocuments(root: string): Promise<MemoryDoc[]> {
  const wikiDir = getWikiDir(root);
  const wiki = readAllPages(root).filter(isActivePage).map(page => wikiDoc(wikiDir, page, 'project'));
  return [...wiki, ...(await projectMemoryDocs(root)), ...notepadDoc(root), ...nativeMemoryDocs(root)];
}

/** Every document a project can see, the library's included, for lookups by id. Each index holds its own part. */
export async function collectMemoryDocs(root: string): Promise<MemoryDoc[]> {
  return [...(await projectIndexDocuments(root)), ...globalWikiDocs()];
}

/**
 * The Claude Code notes of the project as index documents. None unless OMC_MEMORY=1. A note that an active entry replaced is left out
 * while its text is the one the entry names, so a change to the note brings it back.
 */
export function nativeMemoryDocs(root: string): MemoryDoc[] {
  if (!memorySwitch('memory', process.env)) return [];
  const dir = nativeMemoryDir(root, process.env);
  if (dir === null) return [];
  const replaced = replacedNoteKeys(root);
  return readNativeMemoryEntries(root).flatMap((note): MemoryDoc[] => {
    const path = join(dir, note.id);
    const sha256 = sha256Hex(note.body);
    if (replaced.has(noteKey(path, sha256))) return [];
    // The line numbers of a note count from its body: readNativeMemoryEntries does not return the frontmatter's lines.
    const doc: MemoryDoc = {
      key: `native:${note.id}`,
      id: `native:${note.id}`,
      kind: 'native',
      scope: 'project',
      title: note.title,
      aliases: [],
      tags: [],
      content: note.body,
      category: null,
      confidence: null,
      origin: 'inferred',
      sha256,
      path,
      lineStart: 1,
      lineEnd: null,
      updatedAt: Date.parse(`${note.date}T00:00:00Z`),
      expiresAt: null,
    };
    return [doc];
  });
}

/** Keys of the Claude Code notes that an active entry replaced, as path and sha256 of the note text the entry names. */
function replacedNoteKeys(root: string): Set<string> {
  return new Set(listEntries(root).flatMap((entry) => {
    const note = entry.replacedNote;
    return entry.lifecycle === 'active' && note !== undefined ? [noteKey(note.path, note.sha256)] : [];
  }));
}

function noteKey(path: string, sha256: string): string {
  return `${path}\n${sha256}`;
}

/** The pages of the global library; none when the directory does not exist. */
function globalWikiDocs(): MemoryDoc[] {
  const dir = globalWikiDir();
  if (!existsSync(dir)) return [];
  return regularPageNames(dir).flatMap((filename) => {
    try {
      const parsed = parseFrontmatter(readFileSync(join(dir, filename), 'utf-8'));
      if (!parsed) return [];
      const page: WikiPage = { filename, ...parsed };
      return isActivePage(page) ? [wikiDoc(dir, page, 'global')] : [];
    } catch {
      return [];
    }
  });
}

/** Names of the page files in a directory that are regular files: a directory, FIFO or broken link named *.md is left out. */
function regularPageNames(dir: string): string[] {
  return readdirSync(dir).filter(isPageFilename).filter((name) => {
    try {
      return statSync(join(dir, name)).isFile();
    } catch {
      return false;
    }
  });
}

/** Page files of a wiki directory, as paths; none when the directory does not exist. */
function pageFilesIn(dir: string): string[] {
  return existsSync(dir) ? regularPageNames(dir).map(name => join(dir, name)) : [];
}

/**
 * Whether the project memory file that loadProjectMemory reads is this project's own. Under OMC_MEMORY=1 it is the project's
 * file or the file a folder outside git kept before OMC_MEMORY (legacyProjectMemoryPath). It is not when readableMemoryPath
 * falls back to the shared ~/.omc/project-memory.json: that file is another project's memory.
 */
function projectMemoryIsOwn(root: string): boolean {
  if (!memorySwitch('memory', process.env)) return true;
  const readable = readableMemoryPath(root);
  return readable === getMemoryPath(root) || readable === legacyProjectMemoryPath(root);
}

/** The Markdown files of the Claude Code memory folder of the project, which the index holds under OMC_MEMORY=1. */
function nativeNoteFiles(root: string): string[] {
  if (!memorySwitch('memory', process.env)) return [];
  const dir = nativeMemoryDir(root, process.env);
  if (dir === null || !existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.endsWith('.md')).map(name => join(dir, name));
}

/**
 * Files whose change makes the project index stale: the project's wiki pages, the project memory, the notepad and, under
 * OMC_MEMORY=1, the Claude Code notes. The library's pages are covered by the library index's fingerprint (globalFingerprintOf).
 */
function sourceFiles(root: string): string[] {
  return [
    ...pageFilesIn(getWikiDir(root)),
    ...(projectMemoryIsOwn(root) ? [readableMemoryPath(root)] : []),
    getNotepadPath(root),
    ...nativeNoteFiles(root),
  ].filter(file => existsSync(file));
}

/**
 * Hash of the history switch and of each source file's path, size and mtime, in path order. Removals, additions,
 * edits and a copy restored with an older mtime all change it, which a count and the newest mtime do not. The switch
 * is in it because it decides which pages are active, so the same files index differently with it on or off.
 */
function fingerprintOfFiles(files: string[]): string {
  const parts = files.sort().map((file) => {
    const stat = statSync(file);
    return `${file}\n${stat.size}\n${stat.mtimeMs}`;
  });
  parts.unshift(`history:${historyEnabled() ? 1 : 0}`);
  return sha256Hex(parts.join('\n'));
}

function fingerprintOf(root: string): string {
  return fingerprintOfFiles(sourceFiles(root));
}

/** Fingerprint of the library's pages, which the library index is kept against. */
function globalFingerprintOf(): string {
  return fingerprintOfFiles(pageFilesIn(globalWikiDir()));
}

/** Weight of an origin: the default, or the OMC_MEMORY_WEIGHT_<ORIGIN> value when it is a finite number >= 0. */
export function originWeight(origin: MemoryOrigin): number {
  const env = process.env;
  const raw = origin === 'stated' ? env.OMC_MEMORY_WEIGHT_STATED
    : origin === 'unknown' ? env.OMC_MEMORY_WEIGHT_UNKNOWN
      : origin === 'inferred' ? env.OMC_MEMORY_WEIGHT_INFERRED
        : origin === 'imported' ? env.OMC_MEMORY_WEIGHT_IMPORTED
          : env.OMC_MEMORY_WEIGHT_TOOL;
  if (raw === undefined || raw === '') return DEFAULT_ORIGIN_WEIGHTS[origin];
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 0) return value;
  warnOnce(`weight:${origin}`, `[omc] ignoring OMC_MEMORY_WEIGHT_${origin.toUpperCase()}: not a number >= 0`);
  return DEFAULT_ORIGIN_WEIGHTS[origin];
}

/** Similarity of two token sets by the Jaccard index. */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

/** Cosine similarity of two vectors; 0 when either is the zero vector. */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
}

/** The text a document is embedded from; built from a stored row too, so a fill needs no source file. */
function embeddingText(doc: { title: string; aliases: string[]; tags: string[]; content: string }): string {
  return [doc.title, doc.aliases.join(' '), searchedTagsOf(doc.tags).join(' '), doc.content].join('\n');
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS documents (
     key TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL,
     aliases TEXT NOT NULL, tags TEXT NOT NULL, tag_keys TEXT NOT NULL, content TEXT NOT NULL,
     category TEXT, confidence TEXT, origin TEXT NOT NULL, sha256 TEXT NOT NULL,
     text_sha256 TEXT NOT NULL, path TEXT NOT NULL, line_start INTEGER NOT NULL, line_end INTEGER, updated_at REAL NOT NULL,
     expires_at REAL, about TEXT NOT NULL, valid_from TEXT, valid_until TEXT
   )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
     title, aliases, tags, content, doc_key UNINDEXED, tokenize = 'unicode61'
   )`,
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS vectors (
     text_sha256 TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL, vec BLOB NOT NULL,
     PRIMARY KEY (text_sha256, model)
   )`,
  // Texts the endpoint refused as input for a model; they are not sent again for that model.
  `CREATE TABLE IF NOT EXISTS rejected (
     text_sha256 TEXT NOT NULL, model TEXT NOT NULL,
     PRIMARY KEY (text_sha256, model)
   )`,
];

interface IndexState {
  version: number;
  fingerprint: string | null;
}

/** The index is busy: another process holds its file, or its build lock, for longer than this process waits. */
export class IndexBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexBusyError';
  }
}

/** A busy or locked database, as SQLite names it: another process holds the file. */
function isBusy(error: unknown): boolean {
  return /^SQLITE_(BUSY|LOCKED)/.test(sqliteErrorCode(error));
}

/** A file that is not a database, or a damaged one: a build replaces it. */
function isDamage(error: unknown): boolean {
  return /^SQLITE_(CORRUPT|NOTADB)/.test(sqliteErrorCode(error));
}

/** Open the derived index in rollback-journal mode: one file, no -wal or -shm to pair with a replaced file. */
function openIndexDatabase(path: string): FtsDatabase {
  return openFtsDatabase(path, 'DELETE');
}

/** Open an existing index to read it: no directory is made, no journal mode is set and writes are refused. */
function openIndexDatabaseReadOnly(path: string): FtsDatabase {
  return openFtsDatabaseReadOnly(path);
}

/**
 * The stored version and fingerprint, or null when there is no index or the file is not a usable database. With `readOnly`
 * the file is opened without writes. A busy or locked file throws IndexBusyError: another process holds it, so it is not taken
 * for a missing or damaged index, which a build would replace.
 */
function readState(dbPath: string, readOnly = false): IndexState | null {
  if (!existsSync(dbPath)) return null;
  let store: FtsDatabase;
  try {
    store = readOnly ? openIndexDatabaseReadOnly(dbPath) : openIndexDatabase(dbPath);
  } catch (error) {
    if (error instanceof FtsUnavailableError) throw error;
    if (isBusy(error)) throw new IndexBusyError(errorText(error));
    warnUnrecoveredJournal(dbPath, readOnly, error);
    return null;
  }
  try {
    const version = Number(store.db.pragma('user_version', { simple: true }));
    const row = store.db.prepare("SELECT value FROM meta WHERE key = 'fingerprint'").get() as
      | { value: string }
      | undefined;
    return { version, fingerprint: row?.value ?? null };
  } catch (error) {
    if (isBusy(error)) throw new IndexBusyError(errorText(error));
    warnUnrecoveredJournal(dbPath, readOnly, error);
    return null;
  } finally {
    store.close();
  }
}

/**
 * A read-only open cannot roll back the journal a killed build left, so the index reads as missing until a writable open rolls it back.
 * Logged once per process.
 */
function warnUnrecoveredJournal(dbPath: string, readOnly: boolean, error: unknown): void {
  if (!readOnly || !existsSync(`${dbPath}-journal`)) return;
  if (!/^SQLITE_(READONLY|CANTOPEN)/.test(sqliteErrorCode(error))) return;
  warnOnce('hot-journal', '[omc] a memory index has a journal of an interrupted build, which a read-only search cannot roll back');
}

function metaValue(db: FtsDatabase['db'], key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function setMeta(db: FtsDatabase['db'], key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
}

function insertDocs(db: FtsDatabase['db'], docs: MemoryDoc[]): void {
  const insertDoc = db.prepare(`INSERT INTO documents
    (key, id, kind, scope, title, aliases, tags, tag_keys, content, category, confidence, origin, sha256, text_sha256, path, line_start, line_end, updated_at, expires_at, about, valid_from, valid_until)
    VALUES (@key, @id, @kind, @scope, @title, @aliases, @tags, @tagKeys, @content, @category, @confidence, @origin, @sha256, @textSha256, @path, @lineStart, @lineEnd, @updatedAt, @expiresAt, @about, @validFrom, @validUntil)`);
  const insertFts = db.prepare(
    'INSERT INTO memory_fts (title, aliases, tags, content, doc_key) VALUES (?, ?, ?, ?, ?)',
  );
  const write = db.transaction((rows: MemoryDoc[]) => {
    for (const doc of rows) {
      insertDoc.run({
        key: doc.key,
        id: doc.id,
        kind: doc.kind,
        scope: doc.scope,
        title: doc.title,
        aliases: JSON.stringify(doc.aliases),
        tags: JSON.stringify(doc.tags),
        tagKeys: JSON.stringify(doc.tags.map(tag => tag.toLowerCase())),
        content: doc.content,
        category: doc.category,
        confidence: doc.confidence,
        origin: doc.origin,
        sha256: doc.sha256,
        textSha256: sha256Hex(embeddingText(doc)),
        path: doc.path,
        lineStart: doc.lineStart,
        lineEnd: doc.lineEnd,
        updatedAt: doc.updatedAt,
        expiresAt: doc.expiresAt,
        about: JSON.stringify(doc.about ?? []),
        validFrom: doc.validFrom ?? null,
        validUntil: doc.validUntil ?? null,
      });
      insertFts.run(
        ftsTextOf(doc.title),
        ftsTextOf(doc.aliases.join(' ')),
        ftsTextOf(searchedTagsOf(doc.tags).join(' ')),
        ftsTextOf(doc.content),
        doc.key,
      );
    }
  });
  write(docs);
}

/** Float32 bytes of a vector, the BLOB form. */
function encodeVector(vector: ArrayLike<number>): Buffer {
  return Buffer.from(Float32Array.from(vector).buffer);
}

function decodeVector(blob: Buffer): Float32Array {
  return new Float32Array(new Uint8Array(blob).buffer);
}

/**
 * The embedding configuration, or null when vectors are off: without an egress (no vector is requested), in an off-record
 * session, and for a bad configuration (one warning). Every embedding request goes through here, so the off-record gate covers
 * the index build and both query paths.
 */
function configuredEmbedding(egress: MemoryEgress | undefined): EmbedConfig | null {
  if (!egress || isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) return null;
  try {
    return readEmbedConfig(process.env, egress);
  } catch (error) {
    warnOnce('embed-config', `[omc] vector search is off: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Whether fillVectors may request vectors for the model: the stored model is the model or none, and no vector size is paused.
 * countVectorTexts applies the same gate.
 */
function fillAllowed(storedModel: string | null, paused: string | null, model: string): boolean {
  return (storedModel === null || storedModel === model) && paused === null;
}

/**
 * Embed the documents in the index that have no vector yet for the configured model. It runs on every
 * open, so a vector missing after a failed or skipped fill, or after the endpoint was configured later,
 * is filled by the next query or `omc memory index`. A stored model that differs from the configured one
 * is not re-embedded here: a model change waits for `omc memory index --force`, and so does a vector size that
 * differs from the stored one (latched in the meta table by the first request that shows it). This rule follows
 * openclaw docs/concepts/memory-builtin.md (MIT).
 */
async function fillVectors(db: FtsDatabase['db'], egress: MemoryEgress | undefined, signal?: AbortSignal): Promise<void> {
  const config = configuredEmbedding(egress);
  if (!config || signal?.aborted) return;
  if (!fillAllowed(metaValue(db, 'embed_model'), metaValue(db, DIM_PAUSED_KEY), config.model)) return;

  const rows = db.prepare(`
    SELECT d.text_sha256 AS sha, d.title AS title, d.aliases AS aliases, d.tags AS tags, d.content AS content
    FROM documents d
    WHERE NOT EXISTS (SELECT 1 FROM vectors v WHERE v.text_sha256 = d.text_sha256 AND v.model = ?)
      AND NOT EXISTS (SELECT 1 FROM rejected r WHERE r.text_sha256 = d.text_sha256 AND r.model = ?)
  `).all(config.model, config.model) as Array<{ sha: string; title: string; aliases: string; tags: string; content: string }>;
  const pending = new Map<string, string>();
  for (const row of rows) {
    if (pending.has(row.sha)) continue;
    pending.set(row.sha, embeddingText({
      title: row.title,
      aliases: JSON.parse(row.aliases) as string[],
      tags: JSON.parse(row.tags) as string[],
      content: row.content,
    }));
  }
  const entries = [...pending.entries()];
  const insert = db.prepare('INSERT OR REPLACE INTO vectors (text_sha256, model, dim, vec) VALUES (?, ?, ?, ?)');
  const reject = db.prepare('INSERT OR REPLACE INTO rejected (text_sha256, model) VALUES (?, ?)');
  for (let start = 0; start < entries.length; start += EMBED_BATCH) {
    if (signal?.aborted) return;
    const batch = entries.slice(start, start + EMBED_BATCH);
    let vectors: Array<number[] | null>;
    try {
      vectors = await embedBatch(config, batch.map(([, text]) => text), signal);
    } catch (error) {
      if (signal?.aborted) return;
      warnOnce('embed-request', `[omc] embedding endpoint unavailable, using keyword results: ${errorText(error)}`);
      return;
    }
    const accepted = batch.flatMap(([sha], index) => {
      const vector = vectors[index];
      return vector ? [{ sha, vector }] : [];
    });
    const refused = batch.flatMap(([sha], index) => (vectors[index] === null ? [sha] : []));
    const dim = accepted[0]?.vector.length;
    if (dim !== undefined) {
      const storedDim = metaValue(db, 'embed_dim');
      if (storedDim !== null && Number(storedDim) !== dim) {
        setMeta(db, DIM_PAUSED_KEY, String(dim));
        return;
      }
    }
    db.transaction(() => {
      if (dim !== undefined) {
        for (const { sha, vector } of accepted) insert.run(sha, config.model, dim, encodeVector(vector));
      }
      for (const sha of refused) reject.run(sha, config.model);
    })();
    if (dim !== undefined) {
      setMeta(db, 'embed_model', config.model);
      setMeta(db, 'embed_dim', String(dim));
    }
    if (refused.length > 0) {
      warnOnce('embed-refused', `[omc] embedding endpoint refused ${refused.length} text(s); they stay out of vector search`);
    }
  }
}

/**
 * One vector per text, or null for a text the endpoint refused as input (see isRejectedInput). A batch refused
 * as a whole is retried one text at a time, so one bad text cannot stop the texts after it. A refusal never
 * pauses the endpoint: the caller records the null text as rejected, and it is not sent again for that model.
 */
async function embedBatch(config: EmbedConfig, texts: string[], signal?: AbortSignal): Promise<Array<number[] | null>> {
  try {
    return await embedTexts(config, texts, signal);
  } catch (error) {
    if (!isRejectedInput(error)) throw error;
  }
  const vectors: Array<number[] | null> = [];
  for (const text of texts) {
    try {
      vectors.push((await embedTexts(config, [text], signal))[0]);
    } catch (error) {
      if (!isRejectedInput(error)) throw error;
      vectors.push(null);
    }
  }
  return vectors;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Remove a temporary index file and its journal sidecars. */
function removeIndexFiles(path: string): void {
  for (const file of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
}

/** Temporary files older than this are removed even when their process may still exist. */
const STALE_TEMP_MS = 60 * 60_000;

/** Whether a process with this id exists; EPERM means it exists under another user. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove the temporary copies `<index>.<pid>.<hex>.tmp`, with their journal files, that a build left behind:
 * those of a process that no longer runs, and any older than an hour.
 */
function removeStaleTempFiles(dbPath: string): void {
  const dir = dirname(dbPath);
  const prefix = `${basename(dbPath)}.`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d+)\.[0-9a-f]+\.tmp(?:-journal|-wal|-shm)?$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const path = join(dir, name);
    const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (processAlive(Number(match[1])) && Date.now() - modified < STALE_TEMP_MS) continue;
    rmSync(path, { force: true });
  }
}

/** The file and the sources of one index: what it holds and how it is kept current. */
interface IndexSource {
  dbPath: string;
  /** Fingerprint of the sources as they are now. Read before the documents, so a change made meanwhile is seen by the next open. */
  fingerprint: () => string;
  documents: () => MemoryDoc[] | Promise<MemoryDoc[]>;
  /** Hands the library's vectors over before an index of this schema is rebuilt. Only the project index has one. */
  handOver?: (search: boolean) => Promise<void>;
}

/** Options of opening an index: a forced rebuild, the cancel signal, no vector request, and the egress that allows one. */
export interface MemoryIndexOpenOptions {
  force?: boolean;
  signal?: AbortSignal;
  localOnly?: boolean;
  egress?: MemoryEgress;
  /** Opened for a search: a readable index of this schema is answered with at once, and a missing one is waited for until lockDeadline. */
  search?: boolean;
  /** Epoch ms after which a build lock is no longer waited for. A search sets one deadline for all its opens (SEARCH_LOCK_WAIT_MS). */
  lockDeadline?: number;
}

function projectSource(root: string): IndexSource {
  const dbPath = memoryIndexPath(root);
  return {
    dbPath,
    fingerprint: () => fingerprintOf(root),
    documents: () => projectIndexDocuments(root),
    handOver: search => handOverLibraryVectors(dbPath, search),
  };
}

function librarySource(): IndexSource {
  return {
    dbPath: globalIndexPath(),
    fingerprint: globalFingerprintOf,
    documents: () => globalWikiDocs(),
  };
}

/** Lock of the vector fill of an index: one process fills the vectors of an index at a time. */
function vectorLockPath(dbPath: string): string {
  return `${dbPath}.vectors.lock`;
}

/** Lock of replacing the file of an index, so one process at a time builds and moves it. */
function buildLockPath(dbPath: string): string {
  return `${dbPath}.build.lock`;
}

/**
 * How long a build waits for the build lock of its index when a caller needs the index now: an explicit `omc memory index`, or a refresh.
 * A lock whose owner has died is taken over after the default stale age of file locks (30 s); a live owner keeps its lock, however long
 * its build or fill runs.
 */
const BUILD_LOCK_WAIT_MS = 5_000;

/**
 * How long one search waits, in all, for the build locks of the indexes it has no readable copy of. The wait is async and stays within the
 * recall budget (PROMPT_BUDGET_MS, 4 s, memory-recall/bridge.ts). A readable copy is never waited for: see openIndexAt.
 */
const SEARCH_LOCK_WAIT_MS = 2_000;

/**
 * The library's derived files stay out of git: the state folder of the library holds a `.gitignore` with `*`, written once.
 */
function writeLibraryIgnore(): void {
  const stateDir = join(dirname(globalWikiDir()), 'state');
  const ignore = join(stateDir, '.gitignore');
  if (existsSync(ignore)) return;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(ignore, '*\n');
}

/**
 * Replaces the documents of an index of this schema in place, in one immediate transaction. Vectors and refusals stay: they are
 * keyed by the text, so a page that did not change keeps its vector. Nothing is written when another process has stored this
 * fingerprint meanwhile.
 */
function writeInPlace(dbPath: string, docs: MemoryDoc[], fingerprint: string): void {
  const store = openIndexDatabase(dbPath);
  try {
    const db = store.db;
    db.transaction(() => {
      if (metaValue(db, 'fingerprint') === fingerprint) return;
      db.exec('DROP TABLE IF EXISTS documents; DROP TABLE IF EXISTS memory_fts; DROP TABLE IF EXISTS memory_trigram;');
      for (const statement of SCHEMA_STATEMENTS) db.exec(statement);
      insertDocs(db, docs);
      insertTrigrams(db, docs.map(trigramDocOf));
      setMeta(db, 'fingerprint', fingerprint);
    }).immediate();
  } finally {
    store.close();
  }
}

/**
 * Brings the file of an index up to date under its build lock, and reads its state again once the lock is held. A file of this
 * schema that another process stored meanwhile with the same fingerprint is kept as it is; one with another fingerprint is updated
 * in place, so its vectors stay. Only a missing, older or damaged file, or a forced build (which starts from nothing and drops the
 * vectors), is built in a temporary file and moved over `dbPath`. When the lock is not free within lockWaitMs,
 * IndexBusyError is thrown and the search keeps its other stores. When the old file cannot be replaced (another process has it
 * open, as on Windows), the error is thrown.
 */
async function writeIndexFile(
  dbPath: string,
  docs: MemoryDoc[],
  fingerprint: string,
  force: boolean,
  lockWaitMs: number,
): Promise<void> {
  mkdirSync(dirname(dbPath), { recursive: true });
  const lock = await acquireFileLock(buildLockPath(dbPath), { timeoutMs: lockWaitMs });
  if (!lock) throw new IndexBusyError('the index is being rebuilt by another process');
  try {
    // Under the lock, before the file is read: a temporary copy of a dead build goes whether the file is replaced or updated in place.
    removeStaleTempFiles(dbPath);
    const state = force ? null : readState(dbPath);
    if (state?.version === MEMORY_INDEX_SCHEMA_VERSION) {
      if (state.fingerprint === fingerprint) return;
      try {
        writeInPlace(dbPath, docs, fingerprint);
        return;
      } catch (error) {
        // A damaged file is built again below; any other error is the caller's.
        if (!isDamage(error)) throw error;
      }
    }
    const tmp = `${dbPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      const store = openIndexDatabase(tmp);
      try {
        const db = store.db;
        for (const statement of SCHEMA_STATEMENTS) db.exec(statement);
        insertDocs(db, docs);
        // The trigram rows are appended, so they go in the one transaction that makes them; an engine without the tokenizer writes none.
        db.transaction(() => insertTrigrams(db, docs.map(trigramDocOf)))();
        setMeta(db, 'fingerprint', fingerprint);
        db.pragma(`user_version = ${MEMORY_INDEX_SCHEMA_VERSION}`);
      } finally {
        store.close();
      }
      renameSync(tmp, dbPath);
    } catch (error) {
      removeIndexFiles(tmp);
      throw error;
    }
  } finally {
    releaseFileLockSync(lock);
  }
}

/**
 * Removes the vectors and refusals whose text no document holds, but only when they outnumber the documents: two processes that
 * index different page sets would otherwise delete each other's vectors.
 */
function pruneOrphans(db: FtsDatabase['db']): void {
  const documents = (db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n;
  for (const table of ['vectors', 'rejected']) {
    const orphans = `FROM ${table} WHERE text_sha256 NOT IN (SELECT text_sha256 FROM documents)`;
    const count = (db.prepare(`SELECT COUNT(*) AS n ${orphans}`).get() as { n: number }).n;
    if (count > documents) db.prepare(`DELETE ${orphans}`).run();
  }
}

/**
 * Fills the missing vectors of an index under its vector lock, with no wait: a process that does not get the lock searches by words
 * and by the vectors already stored. The request to the model runs outside every transaction (see fillVectors).
 */
async function fillVectorsLocked(
  store: FtsDatabase,
  dbPath: string,
  egress: MemoryEgress | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (!configuredEmbedding(egress) || signal?.aborted) return;
  const lock = acquireFileLockSync(vectorLockPath(dbPath));
  if (!lock) return;
  try {
    pruneOrphans(store.db);
    await fillVectors(store.db, egress, signal);
  } finally {
    releaseFileLockSync(lock);
  }
}

/** The vectors and refusals of the library's pages that the project index holds, with the model and dimension they were made with. */
interface HandedOver {
  model: string | null;
  dim: string | null;
  vectors: Array<{ text_sha256: string; model: string; dim: number; vec: Buffer }>;
  rejected: Array<{ text_sha256: string; model: string }>;
}

/** The library's rows in the project index, or null when it holds none. Read only. */
function readHandedOver(projectDbPath: string): HandedOver | null {
  const old = openIndexDatabaseReadOnly(projectDbPath);
  try {
    const shas = (old.db.prepare("SELECT DISTINCT text_sha256 AS sha FROM documents WHERE scope = 'global'").all() as Array<{ sha: string }>)
      .map(row => row.sha);
    if (shas.length === 0) return null;
    const marks = shas.map(() => '?').join(', ');
    return {
      model: metaValue(old.db, 'embed_model'),
      dim: metaValue(old.db, 'embed_dim'),
      vectors: old.db.prepare(`SELECT text_sha256, model, dim, vec FROM vectors WHERE text_sha256 IN (${marks})`).all(...shas) as HandedOver['vectors'],
      rejected: old.db.prepare(`SELECT text_sha256, model FROM rejected WHERE text_sha256 IN (${marks})`).all(...shas) as HandedOver['rejected'],
    };
  } finally {
    old.close();
  }
}

/**
 * Writes the handed-over rows into the library index. Vectors go in only when the library has no model yet, or the same model and
 * dimension; otherwise they are counted again. Refusals are kept whatever the model, as each is keyed by its model.
 */
function keepHandedOver(db: FtsDatabase['db'], handed: HandedOver): void {
  const model = metaValue(db, 'embed_model');
  const dim = metaValue(db, 'embed_dim');
  if (handed.model !== null && (model === null || model === handed.model) && (dim === null || handed.dim === null || dim === handed.dim)) {
    const insertVector = db.prepare('INSERT OR IGNORE INTO vectors (text_sha256, model, dim, vec) VALUES (?, ?, ?, ?)');
    for (const row of handed.vectors) insertVector.run(row.text_sha256, row.model, row.dim, row.vec);
    if (model === null) setMeta(db, 'embed_model', handed.model);
    if (dim === null && handed.dim !== null) setMeta(db, 'embed_dim', handed.dim);
  }
  const insertRejected = db.prepare('INSERT OR IGNORE INTO rejected (text_sha256, model) VALUES (?, ?)');
  for (const row of handed.rejected) insertRejected.run(row.text_sha256, row.model);
}

/**
 * Hands the library's vectors from the project index to the library index, before the project index is rebuilt without them. It runs
 * first, so the library keeps the vectors its pages already had; a page the library does not have yet is counted again by the library.
 */
async function handOverLibraryVectors(projectDbPath: string, search: boolean): Promise<void> {
  const handed = readHandedOver(projectDbPath);
  if (handed === null) return;
  // A search does not wait for the library's build lock to hand over: a library that cannot be written now counts its vectors again.
  const library = await openGlobalIndex({ localOnly: true, search, lockDeadline: search ? Date.now() : undefined });
  try {
    library.db.transaction(() => keepHandedOver(library.db, handed)).immediate();
  } finally {
    library.close();
  }
}

/**
 * Opens the index of a source, bringing it up to date first: a file whose fingerprint differs, a forced rebuild, a missing file or one
 * of another schema. A file of this schema is updated in place; the vectors are then filled under their lock, unless localOnly is set.
 */
async function openIndexAt(source: IndexSource, options: MemoryIndexOpenOptions): Promise<FtsDatabase> {
  const fingerprint = source.fingerprint();
  const state = readState(source.dbPath);
  const usable = state?.version === MEMORY_INDEX_SCHEMA_VERSION ? state : null;
  if (usable === null || usable.fingerprint !== fingerprint || options.force === true) {
    // A search answers from a readable index of this schema as it is, even when it is stale: its refresh does not wait for the build
    // lock, and a refresh that cannot run now is tried at the next open. Without such an index, or for a forced build, it waits until
    // the search's lockDeadline.
    const serveReadable = options.search === true && usable !== null && options.force !== true;
    const lockWaitMs = serveReadable ? 0
      : options.lockDeadline === undefined ? BUILD_LOCK_WAIT_MS
      : Math.max(0, options.lockDeadline - Date.now());
    try {
      await refreshIndexFile(source, fingerprint, usable !== null, options, lockWaitMs);
    } catch (error) {
      if (!serveReadable) throw error;
      warnOnce('refresh-later', `[omc] memory index refresh is left to the next open: ${errorText(error)}`);
    }
  }
  const store = openIndexDatabase(source.dbPath);
  if (options.localOnly) return store;
  try {
    await fillVectorsLocked(store, source.dbPath, options.egress, options.signal);
  } catch (error) {
    if (isBusy(error)) {
      // Another process writes the vectors now: the index is answered without the ones that were not stored.
      warnOnce('vectors-busy', `[omc] memory index vectors are being written by another process: ${errorText(error)}`);
      return store;
    }
    store.close();
    // Damaged pages under a current meta: one forced build replaces them. The forced open does not come back here, so it cannot loop.
    if (isDamage(error) && options.force !== true) return openIndexAt(source, { ...options, force: true });
    throw error;
  }
  return store;
}

/**
 * Brings the file of a source up to date: hands the library's vectors over first (a project index of the previous layout), reads the
 * documents, and writes the file under its build lock, waiting lockWaitMs for the lock. A busy file or lock is an IndexBusyError.
 */
async function refreshIndexFile(
  source: IndexSource,
  fingerprint: string,
  hasReadable: boolean,
  options: MemoryIndexOpenOptions,
  lockWaitMs: number,
): Promise<void> {
  if (hasReadable && source.handOver) {
    try {
      await source.handOver(options.search === true);
    } catch (error) {
      // The vectors are a cache: without the hand-over the library counts them again.
      warnOnce('hand-over', `[omc] library vectors were not handed over: ${errorText(error)}`);
    }
  }
  const docs = await source.documents();
  try {
    await writeIndexFile(source.dbPath, docs, fingerprint, options.force === true, lockWaitMs);
  } catch (error) {
    if (isBusy(error)) throw new IndexBusyError(errorText(error));
    throw error;
  }
}

/**
 * Opens the index of a project, bringing it up to date first (see openIndexAt). Throws FtsUnavailableError when better-sqlite3 or
 * FTS5 is missing. With `localOnly` no vector is requested, neither filled nor stored. Without `egress` no vector is requested
 * either; with it, the egress decides whether the remote endpoint may be called (see readEmbedConfig).
 */
export async function openMemoryIndex(root: string, options: MemoryIndexOpenOptions = {}): Promise<FtsDatabase> {
  return openIndexAt(projectSource(root), options);
}

/**
 * Opens the index of the global library, which holds the library's pages only. It is built on its first open; a project index built
 * before the library index existed hands its library vectors over (see handOverLibraryVectors).
 */
export async function openGlobalIndex(options: MemoryIndexOpenOptions = {}): Promise<FtsDatabase> {
  try {
    writeLibraryIgnore();
  } catch (error) {
    // The ignore file keeps the derived files out of git; the index works without it.
    warnOnce('library-ignore', `[omc] the library's .gitignore was not written: ${errorText(error)}`);
  }
  return openIndexAt(librarySource(), options);
}

/**
 * Build or refresh the index of a project root and fill its missing vectors. The refresh child of scripts/lib/memory-refresh.mjs
 * calls it through the bridge; a failure throws, and the bridge keeps the index in place. `egress` is the egress of the refresh:
 * no vector request is made without one, and none to a remote endpoint under a forbidden one.
 */
export async function refreshIndex(root: string, egress?: MemoryEgress): Promise<void> {
  try {
    (await openMemoryIndex(root, { egress })).close();
  } finally {
    // The library is refreshed with the project when the scope asks for it. Its failure is logged and does not fail the project.
    if (memoryScopes().includes('global') && existsSync(globalWikiDir())) {
      try {
        await refreshGlobalIndex(egress);
      } catch (error) {
        logIndexFailure(error);
      }
    }
  }
}

/**
 * Build or refresh the index of the global library. A failure throws to the caller; refreshIndex logs it instead, so a project
 * refresh does not fail because of its library.
 */
export async function refreshGlobalIndex(egress?: MemoryEgress): Promise<void> {
  const library = await openGlobalIndex({ egress });
  library.close();
}

/** What an index file of this schema keeps for the vector fill of one model, read without writes (see storedVectorsOf). */
interface StoredVectors {
  /** The model the stored vectors were made with, or null when there are none. */
  storedModel: string | null;
  /** The paused vector size, or null when the search is not paused. */
  paused: string | null;
  /** Hashes of the texts with a vector or a refusal for the model: these texts are not sent again. */
  covered: Set<string>;
}

/**
 * What an index file of this schema keeps for the model, read only. Null for a missing, older or damaged file: a build starts such a file
 * from nothing (see writeIndexFile), so it keeps no vectors.
 */
function storedVectorsOf(dbPath: string, model: string): StoredVectors | null {
  if (readState(dbPath, true)?.version !== MEMORY_INDEX_SCHEMA_VERSION) return null;
  let store: FtsDatabase;
  try {
    store = openIndexDatabaseReadOnly(dbPath);
  } catch (error) {
    if (isDamage(error)) return null;
    throw error;
  }
  try {
    const rows = store.db.prepare(`
      SELECT text_sha256 AS sha FROM vectors WHERE model = ?
      UNION
      SELECT text_sha256 AS sha FROM rejected WHERE model = ?
    `).all(model, model) as Array<{ sha: string }>;
    return {
      storedModel: metaValue(store.db, 'embed_model'),
      paused: metaValue(store.db, DIM_PAUSED_KEY),
      covered: new Set(rows.map(row => row.sha)),
    };
  } catch (error) {
    if (isDamage(error)) return null;
    throw error;
  } finally {
    store.close();
  }
}

/**
 * The texts of one index that a build sends to the vector endpoint for the model: the distinct texts of its documents with no vector and
 * no refusal for the model, under the gate of fillVectors. A forced build starts the file from nothing; otherwise a file of this schema
 * keeps its vectors and refusals (see writeInPlace).
 */
async function textsToSendOf(source: IndexSource, model: string, force: boolean): Promise<number> {
  const stored = force ? null : storedVectorsOf(source.dbPath, model);
  if (stored !== null && !fillAllowed(stored.storedModel, stored.paused, model)) return 0;
  const shas = new Set((await source.documents()).map(doc => sha256Hex(embeddingText(doc))));
  return [...shas].filter(sha => !stored?.covered.has(sha)).length;
}

/**
 * The texts `omc memory index` would send to the vector endpoint: those of the project index and, with `library`, those of the library
 * index, under the rules of fillVectors. Read only: nothing is written and no request is made. Zero when no vector is requested (see
 * configuredEmbedding). Not counted: a build that stops early, after an answer with another vector size, a failed request or a busy lock.
 */
export async function countVectorTexts(
  root: string,
  options: { force: boolean; library: boolean; egress: MemoryEgress | undefined },
): Promise<number> {
  const config = configuredEmbedding(options.egress);
  if (!config) return 0;
  let total = await textsToSendOf(projectSource(root), config.model, options.force);
  if (options.library) total += await textsToSendOf(librarySource(), config.model, options.force);
  return total;
}

/**
 * The index at a path as it is on disk: no build, no refresh and no write, whatever its sources. Null when there is no index of
 * this schema version. Its fingerprint is not compared, so an index older than its sources is searched as it is.
 */
function existingIndexAt(dbPath: string): FtsDatabase | null {
  const state = readState(dbPath, true);
  if (!state || state.version !== MEMORY_INDEX_SCHEMA_VERSION) return null;
  return openIndexDatabaseReadOnly(dbPath);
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
  scope: MemoryScope;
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
  line_end: number | null;
  updated_at: number;
  expires_at: number | null;
  about: string;
  valid_from: string | null;
  valid_until: string | null;
}

function docFromRow(row: DocumentRow): MemoryDoc {
  return {
    key: row.key,
    id: row.id,
    kind: row.kind,
    scope: row.scope,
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
    lineEnd: row.line_end,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at ?? null,
    about: JSON.parse(row.about) as string[],
    validFrom: row.valid_from,
    validUntil: row.valid_until,
  };
}

/** A document that memory-rank.ts admitted: its order score from that module, its reasons and its vector. */
interface RankCandidate {
  doc: MemoryDoc;
  rank: number;
  /** Vector similarity of the query to the document, when known. */
  meaning?: number;
  /** Admitted by the query words, not by the vector alone: it is picked before any vector-only candidate. */
  byWords: boolean;
  reasons: MemoryRankReason;
  tokens: Set<string>;
  vector?: Float32Array;
}

/** Cosine of two vectors when both are known, otherwise the Jaccard index of the tokens. */
function pairSimilarity(a: RankCandidate, b: RankCandidate): number {
  if (a.vector && b.vector) return cosine(a.vector, b.vector);
  return jaccard(a.tokens, b.tokens);
}

/**
 * Order the admitted candidates by rank x origin weight x utility factor. Candidates admitted by the query words are
 * picked before those admitted by the vector alone, whatever their weights. With MMR on, the
 * next pick maximises lambda x score - (1 - lambda) x the largest similarity
 * to the picks so far, so a near-copy of a picked page yields to a different one.
 */
export function rankMatches(
  candidates: RankCandidate[],
  options: {
    limit: number;
    mmr: boolean;
    tokens: readonly string[];
    mask?: (text: string) => string;
    /** Multiplier of a document's score (memory utility, OMC_MEMORY_UTILITY=1); 1 when omitted. */
    factorOf?: (doc: MemoryDoc) => number;
  },
): MemoryWikiMatch[] {
  const scored = candidates.map(c => {
    const factor = options.factorOf?.(c.doc) ?? 1;
    return { ...c, factor, score: c.rank * originWeight(c.doc.origin) * factor };
  });
  scored.sort((a, b) => b.score - a.score);

  const picked: typeof scored = [];
  const rest = [...scored];
  while (picked.length < options.limit && rest.length > 0) {
    // The word-admitted candidates are the lane that is picked from while any is left; the vector-only ones wait for it.
    const words = rest.filter(candidate => candidate.byWords);
    const lane = words.length > 0 ? words : rest;
    let best = lane[0];
    if (options.mmr && picked.length > 0) {
      let bestValue = -Infinity;
      for (const candidate of lane) {
        const similarity = Math.max(...picked.map(p => pairSimilarity(candidate, p)));
        const value = MMR_LAMBDA * candidate.score - (1 - MMR_LAMBDA) * similarity;
        if (value > bestValue) {
          bestValue = value;
          best = candidate;
        }
      }
    }
    rest.splice(rest.indexOf(best), 1);
    picked.push(best);
  }
  return picked.map((c) => {
    const text = options.mask ? options.mask(c.doc.content) : c.doc.content;
    const hit = hitOffset(text, options.tokens);
    return {
      doc: c.doc,
      score: Math.round(c.score * 1000) / 1000,
      reasons: c.reasons,
      preview: previewOf(text, hit, c.doc.content.length),
      citation: citationOf(c.doc, text, hit),
      ...(c.meaning === undefined ? {} : { meaning: c.meaning }),
      ...(options.factorOf === undefined ? {} : { factor: c.factor }),
    };
  });
}

/** Character offset of the first query token in the content, or 0 when none is found. */
function hitOffset(content: string, tokens: readonly string[]): number {
  const wanted = new Set(tokens);
  return tokenSpans(content).find(span => wanted.has(span.token))?.start ?? 0;
}

/**
 * A window of at most PREVIEW_CHARS around the hit, with `…` where the text goes on. `text` is the page text the hit was
 * found in (the stored content or its masked form); `fullLength` is the stored length.
 */
function previewOf(text: string, hit: number, fullLength: number): MemoryPreview {
  const length = text.length;
  let start = Math.max(0, hit - PREVIEW_BEFORE);
  const end = Math.min(length, start + PREVIEW_CHARS);
  start = Math.max(0, end - PREVIEW_CHARS);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return {
    text: `${start > 0 ? '…' : ''}${body}${end < length ? '…' : ''}`,
    truncated: start > 0 || end < length,
    fullLength,
  };
}

/** Path, lines, snippet and sha256 of the file that hold the hit; `text` is the page text the hit was found in. */
function citationOf(doc: MemoryDoc, text: string, hit: number): MemoryCitation {
  const end = Math.min(text.length, hit + SNIPPET_CHARS);
  const newlinesBefore = (index: number) => text.slice(0, index).split('\n').length - 1;
  // A note or directive is one entry of the memory file, so its lines are the entry's, not the newlines of its content.
  const lines = doc.lineEnd === null
    ? { start: doc.lineStart + newlinesBefore(hit), end: doc.lineStart + newlinesBefore(end) }
    : { start: doc.lineStart, end: doc.lineEnd };
  return {
    path: doc.path,
    line_start: lines.start,
    line_end: lines.end,
    offset: hit,
    snippet: text.slice(hit, end),
    sha256: doc.sha256,
  };
}

/** The live document with this public id (`wiki:<slug>`, `note:<timestamp>`, `directive:<timestamp>`, `notepad:main`; a second note or directive with the same timestamp ends in `:<index>`), or null. An expired directive is not live. */
export async function findMemoryDoc(root: string, id: string): Promise<MemoryDoc | null> {
  const now = Date.now();
  const docs = await collectMemoryDocs(root);
  return docs.find(doc => doc.id === id && (doc.expiresAt === null || doc.expiresAt > now)) ?? null;
}

/**
 * Whether the vectors of one index cannot answer for this model: it holds another model, or its vector size is latched as paused.
 * With a query vector, a stored size that differs from the query's pauses the index too; the size is latched unless `readOnly`.
 */
function vectorsPaused(db: FtsDatabase['db'], model: string, query: Float32Array | null, readOnly: boolean): boolean {
  const storedModel = metaValue(db, 'embed_model');
  if (storedModel !== null && storedModel !== model) return true;
  if (metaValue(db, DIM_PAUSED_KEY) !== null) return true;
  const storedDim = metaValue(db, 'embed_dim');
  if (query === null || storedDim === null || Number(storedDim) === query.length) return false;
  if (!readOnly) setMeta(db, DIM_PAUSED_KEY, String(query.length));
  return true;
}

/**
 * Whether a store takes no query vector, judged before the search loop. A store whose meta cannot be read counts as paused here: the
 * loop judges it again and leaves it out when it is busy or damaged.
 */
function pausedForQuery(db: FtsDatabase['db'], model: string): boolean {
  try {
    return vectorsPaused(db, model, null, true);
  } catch {
    return true;
  }
}

/** The query vector of the configured model, or null when the endpoint fails (one warning). */
async function embedQuery(config: EmbedConfig, queryText: string, signal?: AbortSignal): Promise<Float32Array | null> {
  try {
    const [vector] = await embedTexts(config, [queryText], signal);
    return Float32Array.from(vector);
  } catch (error) {
    if (!signal?.aborted) {
      warnOnce('embed-request', `[omc] embedding endpoint unavailable, using keyword results: ${errorText(error)}`);
    }
    return null;
  }
}

/**
 * The query vector of one call, embedded by the first search that asks for it and shared by the rest (see MemoryWikiOptions.queryVector).
 * The egress must be the one the searches of the call take.
 */
export function sharedQueryVector(queryText: string, egress: MemoryEgress | undefined): () => Promise<Float32Array | null> {
  let pending: Promise<Float32Array | null> | undefined;
  return () => {
    pending ??= (async () => {
      const config = configuredEmbedding(egress);
      return config === null ? null : embedQuery(config, queryText);
    })();
    return pending;
  };
}

/** What a search may return: kinds, scopes, the category and tags filters, and the expiry of directives at `now`. */
interface SearchFilter {
  kinds: MemoryKind[];
  scopes: MemoryScope[];
  category?: string;
  tags?: string[];
  about?: string[];
  now: number;
}

/**
 * SQL conditions over `documents d` for a filter. The FTS and vector candidates both take them, so the
 * limit is applied to documents that already pass the filter, not before it.
 */
function filterSql(filter: SearchFilter): { sql: string; params: unknown[] } {
  const conditions = [
    `d.kind IN (${filter.kinds.map(() => '?').join(', ')})`,
    `d.scope IN (${filter.scopes.map(() => '?').join(', ')})`,
    '(d.expires_at IS NULL OR d.expires_at > ?)',
  ];
  const params: unknown[] = [...filter.kinds, ...filter.scopes, filter.now];
  if (filter.category) {
    conditions.push('d.category = ?');
    params.push(filter.category);
  }
  if (filter.tags && filter.tags.length > 0) {
    // Tags compare lower-cased on both sides, as query.ts does; tag_keys holds the lower-cased stored tags.
    conditions.push(`EXISTS (SELECT 1 FROM json_each(d.tag_keys) WHERE json_each.value IN (${filter.tags.map(() => '?').join(', ')}))`);
    params.push(...filter.tags.map(tag => tag.toLowerCase()));
  }
  if (filter.about && filter.about.length > 0) {
    conditions.push(`EXISTS (SELECT 1 FROM json_each(d.about) WHERE json_each.value IN (${filter.about.map(() => '?').join(', ')}))`);
    params.push(...filter.about);
  }
  return { sql: conditions.join(' AND '), params };
}

/** Vectors stored for a model that pass the filter, with their cosine to the query. */
function vectorsFor(
  db: FtsDatabase['db'],
  model: string,
  query: Float32Array,
  filter: SearchFilter,
): Map<string, { cos: number; vector: Float32Array }> {
  const where = filterSql(filter);
  // The size is checked too: a vector of another size cannot be compared with the query.
  const rows = db.prepare(`
    SELECT d.key AS key, v.vec AS vec
    FROM documents d JOIN vectors v ON v.text_sha256 = d.text_sha256 AND v.model = ?
    WHERE v.dim = ? AND ${where.sql}
  `).all(model, query.length, ...where.params) as Array<{ key: string; vec: Buffer }>;
  const result = new Map<string, { cos: number; vector: Float32Array }>();
  for (const row of rows) {
    const vector = decodeVector(row.vec);
    result.set(row.key, { cos: cosine(query, vector), vector });
  }
  return result;
}

/** UTC day, YYYY-MM-DD, of an epoch time: the day memory-rank.ts compares. A time Date cannot show gives the epoch day. */
function utcDay(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '1970-01-01' : date.toISOString().slice(0, 10);
}

/** The memory-rank.ts kind of each document kind. A Claude Code note is a `claude` entry there. */
const RANK_KIND: Record<MemoryKind, MemoryRankKind> = {
  wiki: 'wiki',
  note: 'note',
  directive: 'directive',
  notepad: 'notepad',
  native: 'claude',
};

/** The memory-rank.ts candidate of a document. Its project is this root; the global library has none. */
function rankCandidateOf(doc: MemoryDoc, project: string, meaning: number | undefined): MemoryRankCandidate {
  return {
    id: doc.id,
    project: doc.scope === 'global' ? null : project,
    scope: doc.scope === 'global' ? 'global' : 'project',
    kind: RANK_KIND[doc.kind],
    title: doc.title,
    aliases: doc.aliases,
    tags: doc.tags,
    body: doc.content,
    created: utcDay(doc.updatedAt),
    ...(meaning === undefined ? {} : { meaning }),
  };
}

/** The text the trigram table holds for a document: its fields, one per line. */
function trigramDocOf(doc: MemoryDoc): TrigramDoc {
  return { key: doc.key, text: [doc.title, doc.aliases.join(' '), searchedTagsOf(doc.tags).join(' '), doc.content].join('\n') };
}

/**
 * The documents that may match a query, before memory-rank.ts admits them: the word index's hits and, in the any-word mode, the
 * trigram table's hits for inflections and typos. Both take the filter. Without a trigram table only the word index answers.
 * `meaningKeys` are the documents whose vector clears the threshold; they join the pool so that memory-rank.ts can admit them.
 */
function poolOf(
  db: FtsDatabase['db'],
  query: { text: string; match: string | null; mode: MemoryMatchMode },
  where: { sql: string; params: unknown[] },
  limit: number,
  meaningKeys: readonly string[],
): DocumentRow[] {
  const byKey = new Map<string, DocumentRow>();
  if (query.match !== null) {
    const rows = db.prepare(`
      SELECT d.*, -bm25(memory_fts, ${BM25_WEIGHTS}) AS relevance
      FROM memory_fts JOIN documents d ON d.key = memory_fts.doc_key
      WHERE memory_fts MATCH ? AND ${where.sql}
      ORDER BY relevance DESC
      LIMIT ?
    `).all(query.match, ...where.params, limit) as DocumentRow[];
    for (const row of rows) byKey.set(row.key, row);
  }
  if (query.mode === 'any') {
    const found = searchTrigrams(db, query.text, { match: 'any' }, limit);
    const keys = found.supported ? found.hits.map(hit => hit.key).filter(key => !byKey.has(key)) : [];
    if (keys.length > 0) {
      const rows = db.prepare(`SELECT d.* FROM documents d WHERE d.key IN (${keys.map(() => '?').join(', ')}) AND ${where.sql}`)
        .all(...keys, ...where.params) as DocumentRow[];
      for (const row of rows) byKey.set(row.key, row);
    }
  }
  const extra = meaningKeys.filter(key => !byKey.has(key));
  if (extra.length > 0) {
    const rows = db.prepare(`SELECT d.* FROM documents d WHERE d.key IN (${extra.map(() => '?').join(', ')}) AND ${where.sql}`)
      .all(...extra, ...where.params) as DocumentRow[];
    for (const row of rows) byKey.set(row.key, row);
  }
  return [...byKey.values()];
}

/**
 * The entries of one index that hold each query word, for the word weights of memory-rank.ts (its MemoryRankCorpus). The index
 * stores the search tokens of each field (see ftsTextOf), so one MATCH on a token counts the entries that hold that word exactly,
 * as the ranker does. One query per word, each as long as the word's entries.
 */
function corpusWordCounts(
  db: FtsDatabase['db'],
  where: { sql: string; params: unknown[] },
  words: readonly string[],
): Map<string, number> {
  const byWord = db.prepare(`
    SELECT COUNT(*) AS n FROM memory_fts JOIN documents d ON d.key = memory_fts.doc_key
    WHERE memory_fts MATCH ? AND ${where.sql}
  `);
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (byWord.get(`"${word}"`, ...where.params) as { n: number }).n);
  return counts;
}

/**
 * The similarity a vector needs to make a hit on its own: the threshold readModelThreshold holds for the model and dimension,
 * raised to `floor` when the caller asks for a higher one. Null when the model has no calibrated threshold.
 */
function meaningThreshold(model: string, dimension: number, floor: number | undefined): number | null {
  const calibrated = readModelThreshold(model, dimension);
  if (calibrated === null) return null;
  return floor === undefined ? calibrated : Math.max(calibrated, floor);
}

/** The result of a search over nothing: no index, or no memory location to index. */
function emptySearch(): MemoryWikiSearch {
  return { matches: [], vectorPaused: false, searched: 0, meaningMin: null };
}

/**
 * A store a search reads: the scope of the documents it holds, and how to build its index again when its data is damaged (null for a
 * read-only search, which builds nothing).
 */
interface OpenedIndex {
  scope: MemoryScope;
  store: FtsDatabase;
  rebuild: (() => Promise<FtsDatabase>) | null;
}

function closeAll(opened: readonly OpenedIndex[]): void {
  for (const { store } of opened) store.close();
}

/** A store that cannot be opened or built: the reason is logged once, and the search goes on without that store. */
function logIndexFailure(error: unknown): void {
  const missing = error instanceof FtsUnavailableError;
  warnOnce(missing ? 'unavailable' : 'index-open', `[omc] memory index unavailable, using keyword search: ${errorText(error)}`);
}

/**
 * Ranks the documents of the opened indexes together: the candidates of every store go through one rankMemory and one MMR. `root`
 * is the project the search runs for, or null for the library alone, which belongs to no project. `unanswered` names the scopes that
 * did not answer before this call.
 */
async function rankOpenedIndexes(
  root: string | null,
  opened: OpenedIndex[],
  queryText: string,
  options: MemoryWikiOptions,
  unanswered: readonly MemoryScope[],
  canRebuild = true,
): Promise<MemoryWikiSearch | null> {
  const queryTokens = tokensOf(queryText);
  const mode = options.mode ?? 'any';
  const match = matchExpression(queryTokens, mode);
  const poolSize = Math.max(options.limit * 5, CANDIDATE_MINIMUM);
  // The query is embedded once, with the configured model, and only when some index can take its vector: an index with another
  // model or a latched size gets no request (see vectorsPaused).
  const config = options.localOnly ? null : configuredEmbedding(options.egress);
  const embedQueryNow = config !== null && options.signal?.aborted !== true
    && opened.some(({ store }) => !pausedForQuery(store.db, config.model));
  const queryVector = embedQueryNow ? await (options.queryVector ? options.queryVector() : embedQuery(config, queryText, options.signal)) : null;
  if (options.signal?.aborted) return null;

  const now = options.now ?? Date.now();
  // A vector makes a hit on its own only when the model has a calibrated threshold, and only in the any-word mode: the all and
  // phrase modes keep requiring their words, so a stricter search stays stricter.
  const meaningMin = queryVector && config && mode === 'any'
    ? meaningThreshold(config.model, queryVector.length, options.meaningMin)
    : null;
  const docs: MemoryDoc[] = [];
  // The word weights count the whole index of each store that answers, not the pool of its hits (see MemoryRankCorpus).
  const words = queryWordsOf(queryText);
  const corpusWords = new Map<string, number>();
  let corpusEntries = 0;
  const vectorOf = new Map<string, { cos: number; vector: Float32Array }>();
  let searched = 0;
  let vectorPaused = false;
  // A store is judged on its own: a store whose data is damaged is left out, and the others still answer.
  const damaged: OpenedIndex[] = [];
  const busy: OpenedIndex[] = [];
  for (const entry of opened) {
    const { scope, store } = entry;
    try {
      const filter: SearchFilter = {
        kinds: options.kinds && options.kinds.length > 0 ? options.kinds : ['wiki'],
        scopes: [scope],
        category: options.category,
        tags: options.tags,
        about: options.about,
        now,
      };
      const where = filterSql(filter);
      const passing = (store.db.prepare(`SELECT COUNT(*) AS n FROM documents d WHERE ${where.sql}`)
        .get(...where.params) as { n: number }).n;
      // Each index is judged on its own, so a paused library is reported even when the project index answers the query.
      const paused = config !== null && vectorsPaused(store.db, config.model, queryVector, options.readOnly === true);
      if (paused) vectorPaused = true;
      const vectors = queryVector && config && !paused
        ? vectorsFor(store.db, config.model, queryVector, filter)
        : null;
      const meaningKeys = vectors && meaningMin !== null
        ? [...vectors]
          .filter(([, found]) => found.cos >= meaningMin)
          .sort((a, b) => b[1].cos - a[1].cos)
          .slice(0, poolSize)
          .map(([key]) => key)
        : [];
      for (const [key, found] of vectors ?? []) vectorOf.set(key, found);
      const pool = poolOf(store.db, { text: queryText, match, mode }, where, poolSize, meaningKeys).map(docFromRow);
      // A store counts as a whole or not at all: its hits and its counts are both taken only when both read.
      const counts = corpusWordCounts(store.db, where, words);
      docs.push(...pool);
      for (const [word, n] of counts) corpusWords.set(word, (corpusWords.get(word) ?? 0) + n);
      corpusEntries += passing;
      searched += passing;
    } catch (error) {
      if (isBusy(error)) {
        busy.push(entry);
        continue;
      }
      if (!isDamage(error)) throw error;
      warnOnce('damaged', `[omc] memory index holds damaged data: ${errorText(error)}`);
      damaged.push(entry);
    }
  }
  const missing: MemoryScope[] = [...unanswered];
  if (busy.length > 0) {
    // Another process holds a store busy after it was opened: this search leaves that scope out and names it. A project left out gives null.
    for (const entry of busy) {
      entry.store.close();
      opened.splice(opened.indexOf(entry), 1);
      missing.push(entry.scope);
    }
    if (opened.length === 0 || busy.some(entry => entry.scope === 'project')) return null;
  }
  if (damaged.length > 0) {
    for (const entry of damaged) {
      entry.store.close();
      opened.splice(opened.indexOf(entry), 1);
    }
    // A damaged index is built again, once, and the search runs over the rebuilt stores; the ones that cannot be built are left out.
    const rebuilt: OpenedIndex[] = [];
    if (canRebuild) {
      for (const entry of damaged) {
        if (entry.rebuild === null) continue;
        try {
          rebuilt.push({ scope: entry.scope, store: await entry.rebuild(), rebuild: entry.rebuild });
        } catch (error) {
          logIndexFailure(error);
        }
      }
    }
    opened.push(...rebuilt);
    // A damaged index that is not rebuilt leaves its scope out of the answer, and the scope is named.
    missing.push(...damaged.map(entry => entry.scope).filter(scope => !rebuilt.some(item => item.scope === scope)));
    // A project index that stays damaged gives null, as a project that cannot be opened does: the keyword search answers with its pages.
    if (damaged.some(entry => entry.scope === 'project') && !rebuilt.some(entry => entry.scope === 'project')) return null;
    if (rebuilt.length > 0) {
      // The query vector is embedded already, and the search over the rebuilt stores takes it as it is: the endpoint is not asked again.
      const again = embedQueryNow ? { ...options, queryVector: async () => queryVector } : options;
      return rankOpenedIndexes(root, opened, queryText, again, missing, false);
    }
    if (opened.length === 0) return null;
  }
  const hits = rankMemory(
    {
      text: queryText,
      project: root ?? '',
      today: utcDay(now),
      ...(meaningMin === null ? {} : { meaningMin }),
      ...(options.memory === undefined ? {} : { memory: options.memory }),
      corpus: { entries: corpusEntries, words: corpusWords },
    },
    docs.map(doc => rankCandidateOf(doc, root ?? '', vectorOf.get(doc.key)?.cos)),
  );
  const docById = new Map(docs.map(doc => [doc.id, doc]));
  const candidates: RankCandidate[] = [];
  for (const hit of hits) {
    const doc = docById.get(hit.candidate.id);
    if (!doc) continue;
    candidates.push({
      doc,
      rank: hit.score,
      byWords: hit.byWords,
      reasons: hit.reason,
      tokens: new Set(tokensOf(`${doc.title} ${doc.content}`)),
      meaning: vectorOf.get(doc.key)?.cos,
      vector: vectorOf.get(doc.key)?.vector,
    });
  }
  const effects = root !== null && utilityEnabled() ? utilityEffects(resolveMemoryUtilityRoot(root)) : null;
  const matches = rankMatches(candidates, {
    limit: options.limit,
    mmr: process.env.OMC_MEMORY_MMR !== '0',
    tokens: queryTokens,
    mask: options.mask,
    factorOf: effects ? doc => effects.get(doc.id)?.factor ?? 1 : undefined,
  });
  return {
    matches,
    vectorPaused,
    searched,
    meaningMin,
    ...(embedQueryNow && queryVector === null ? { queryVectorFailed: true as const } : {}),
    ...(missing.length > 0 ? { unanswered: missing } : {}),
  };
}

/**
 * The open options of a search: its signal, vector policy and egress, and the search policy of openIndexAt. Every open of one search
 * takes the same lockDeadline, so the locks of all its indexes share one wait of SEARCH_LOCK_WAIT_MS.
 */
function searchOpenOptions(options: MemoryWikiOptions): MemoryIndexOpenOptions {
  return {
    signal: options.signal,
    localOnly: options.localOnly,
    egress: options.egress,
    search: true,
    lockDeadline: Date.now() + SEARCH_LOCK_WAIT_MS,
  };
}

/**
 * Search wiki pages through the indexes of the scopes asked for (OMC_MEMORY_SCOPE when not given): the project's index for `project`,
 * the library's for `global`. A scope whose index cannot be used (no SQLite engine with FTS5, a build that failed, a busy file) is
 * logged once and left out, so the other scope still answers; a project that cannot be used, a project index whose data is damaged and
 * not built again, or no scope at all, gives null, and the caller then keeps the keyword search. The hits are the documents memory-rank.ts admits for the query; with OMC_EMBED_URL set, the cosine
 * of the vectors orders them.
 */
export async function searchMemoryWiki(
  root: string,
  queryText: string,
  options: MemoryWikiOptions,
): Promise<MemoryWikiSearch | null> {
  if (options.signal?.aborted) return null;
  // Under OMC_MEMORY=1 a directory with no memory location (a home directory, a filesystem root) has no memory to search.
  if (memorySwitch('memory', process.env) && !resolveMemoryLocation(root, process.env).ok) return emptySearch();
  const scopes = options.scopes ?? memoryScopes();
  const openOptions = searchOpenOptions(options);
  const opened: OpenedIndex[] = [];
  const unanswered: MemoryScope[] = [];
  // Each scope opens on its own: a store that fails is logged and named, and the other scope still answers. A project that was asked for and
  // fails gives null: the keyword search answers with the project's pages, which the library alone cannot stand in for.
  const openScope = async (
    scope: MemoryScope,
    open: () => Promise<FtsDatabase | null>,
    rebuild: (() => Promise<FtsDatabase>) | null,
  ): Promise<boolean> => {
    try {
      const store = await open();
      if (store !== null) opened.push({ scope, store, rebuild });
      return true;
    } catch (error) {
      unanswered.push(scope);
      logIndexFailure(error);
      return false;
    }
  };
  if (scopes.includes('project')) {
    const opensProject = await openScope(
      'project',
      async () => options.readOnly ? existingIndexAt(memoryIndexPath(root)) : openMemoryIndex(root, openOptions),
      options.readOnly ? null : () => openMemoryIndex(root, { ...openOptions, force: true }),
    );
    if (!opensProject) return null;
  }
  if (scopes.includes('global')) {
    await openScope(
      'global',
      async () => options.readOnly ? existingIndexAt(globalIndexPath()) : openGlobalIndex(openOptions),
      options.readOnly ? null : () => openGlobalIndex({ ...openOptions, force: true }),
    );
  }
  if (opened.length === 0) return unanswered.length > 0 ? null : emptySearch();
  try {
    return await rankOpenedIndexes(root, opened, queryText, options, unanswered);
  } finally {
    closeAll(opened);
  }
}

/**
 * Search the global library alone, from no project: a directory that is no project, or a caller that wants the library's pages only. It
 * reads the library's index and nothing of a project. The result carries the vector threshold the search used. Null as in searchMemoryWiki.
 */
export async function searchGlobalLibrary(queryText: string, options: MemoryWikiOptions): Promise<MemoryWikiSearch | null> {
  if (options.signal?.aborted) return null;
  const openOptions = searchOpenOptions(options);
  const opened: OpenedIndex[] = [];
  try {
    const store = options.readOnly ? existingIndexAt(globalIndexPath()) : await openGlobalIndex(openOptions);
    if (store === null) return emptySearch();
    opened.push({
      scope: 'global',
      store,
      rebuild: options.readOnly ? null : () => openGlobalIndex({ ...openOptions, force: true }),
    });
  } catch (error) {
    logIndexFailure(error);
    return null;
  }
  try {
    return await rankOpenedIndexes(null, opened, queryText, options, []);
  } finally {
    closeAll(opened);
  }
}
