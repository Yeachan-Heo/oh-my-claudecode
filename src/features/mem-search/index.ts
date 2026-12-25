/**
 * The mem index behind the mem tools: the prior transcripts of one project, indexed into the `mem-v2` FTS store. A row is read
 * back by a 10-character id: the first 10 hex digits of the SHA-1 of `<kind>:<reference>:<position>`. The kind names the project
 * (a hash of its root), so projects that share one index file never see each other's rows: the id, the state key and every
 * read carry it. Only rows whose working directory (`cwd`) lies inside the project's roots are indexed. Secrets are masked
 * before a row is stored.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, type Stats } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  getMeta,
  getRow,
  neighbors,
  openStore,
  search,
  setMeta,
  upsert,
  type FtsStore,
  type Row,
} from '../../../scripts/lib/fts-store.mjs';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import {
  closeEvents,
  eventsDbPath,
  observationRows,
  openEventsFile,
  summaryRows,
  type EventsDb,
} from '../../../scripts/lib/observation-store.mjs';
import { getOmcRoot, getWorktreeRoot, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import {
  buildCurrentProjectTargets,
  currentProjectRootsOf,
  extractTranscriptTexts,
  isWithinProject,
} from '../session-history-search/index.js';

/** A row as a transcript reader or a registered source returns it. `pos` orders the rows of one reference. */
interface MemRow {
  pos: number;
  text: string;
  /** Row time in milliseconds. */
  created: number;
  session: string | null;
}

/** A kind of rows: `list` names the references of a project, `read` returns the rows of one reference. */
export interface MemSource {
  kind: string;
  list(projectRoot: string): string[];
  read(ref: string): MemRow[];
}

const SOURCE_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const sources = new Map<string, MemSource>();
const OBSERVATION_KINDS = new Set(['observation', 'summary']);

/** Registers a kind of rows for `indexMemSources`. A kind can be registered once. */
export function registerMemSource(source: MemSource): void {
  if (!SOURCE_KIND_PATTERN.test(source.kind)) throw new TypeError(`mem source kind must match ${SOURCE_KIND_PATTERN}: ${source.kind}`);
  if (sources.has(source.kind)) throw new Error(`mem source ${source.kind} is already registered`);
  sources.set(source.kind, source);
}

export interface MemHit {
  id: string;
  kind: string;
  created: number;
  session: string | null;
  /** The first 80 characters of the row, with whitespace compacted. */
  title: string;
}

export interface MemEntry {
  id: string;
  kind: string;
  created: number;
  session: string | null;
  text: string;
}

const INDEX_NAME = 'mem-v2';
// The index file of the earlier version. Its rows carry no project kind, so the file is removed at the first open.
const LEGACY_INDEX_NAME = 'mem';
const KIND_PREFIX = 'transcript-';
// v3: the state key carries the project kind. A state of an earlier version has another key, so its files are read again.
const STATE_PREFIX = 'transcript-state:v3:';
const TITLE_CHARS = 80;
const SEARCH_CANDIDATES = 50;
const TRANSCRIPT_TARGETS = new Set(['project-transcript', 'legacy-transcript']);

/**
 * The project root a mem tool works on: the git root of a directory it is bound to, or the directory itself when it lies
 * outside git. Without a directory the tools use the host's project, which the caller resolves.
 */
export function memProjectRoot(directory: string): string {
  const resolved = resolve(directory);
  return getWorktreeRoot(resolved) === null ? resolved : resolveToWorktreeRoot(resolved);
}

/** The row kind of a project: `transcript-` and 12 hex digits of the hash of its root. */
function kindOf(projectRoot: string): string {
  return `${KIND_PREFIX}${createHash('sha256').update(resolve(projectRoot)).digest('hex').slice(0, 12)}`;
}

/**
 * Whether a row belongs to a project: its transcript kind names the project, and an observation or summary row carries the
 * events database of the project as its reference.
 */
function belongsToProject(row: Row, projectRoot: string): boolean {
  if (row.kind === kindOf(projectRoot)) return true;
  return OBSERVATION_KINDS.has(row.kind) && row.ref === eventsDbPath(getOmcRoot(projectRoot));
}

function rowId(kind: string, ref: string, pos: number): string {
  return createHash('sha1').update(`${kind}:${ref}:${pos}`).digest('hex').slice(0, 10);
}

function readTranscript(ref: string, roots: string[]): MemRow[] {
  const fallback = Math.floor(statSync(ref).mtimeMs);
  const rows: MemRow[] = [];
  readFileSync(ref, 'utf-8').split('\n').forEach((raw, index) => {
    if (!raw.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const entry = parsed as Record<string, unknown>;
    if (typeof entry.cwd !== 'string' || !isAbsolute(entry.cwd) || !isWithinProject(entry.cwd, roots)) return;
    const texts = extractTranscriptTexts(entry);
    if (texts.length === 0) return;
    const time = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    rows.push({
      pos: index + 1,
      text: maskSecrets(texts.join('\n')),
      created: Number.isFinite(time) ? time : fallback,
      session: typeof entry.sessionId === 'string' ? entry.sessionId : null,
    });
  });
  return rows;
}

// Removes the index file of the earlier version and its WAL and shared-memory companions. A missing file is not an error.
function removeLegacyIndex(stateRoot: string): void {
  const file = join(stateRoot, 'state', 'fts', `${LEGACY_INDEX_NAME}.db`);
  for (const path of [file, `${file}-wal`, `${file}-shm`]) rmSync(path, { force: true });
}

// The observer's observations and summaries, read from the events database of the project. Only with OMC_OBSERVATIONS=1; the
// index can be rebuilt from the database at any time.
function observationRefs(projectRoot: string): string[] {
  if (process.env.OMC_OBSERVATIONS !== '1') return [];
  const file = eventsDbPath(getOmcRoot(projectRoot));
  return existsSync(file) ? [file] : [];
}

function withEvents(file: string, read: (db: EventsDb) => MemRow[]): MemRow[] {
  const db = openEventsFile(file, { create: false });
  if (!db) return [];
  try {
    return read(db);
  } finally {
    closeEvents(db);
  }
}

// The observer indexes the same rows with the same limit: a smaller limit here would drop the older rows from the index.
const OBSERVATION_LIMIT = 100000;

registerMemSource({
  kind: 'observation',
  list: observationRefs,
  read: (ref) => withEvents(ref, (db) => observationRows(db, OBSERVATION_LIMIT).map((row) => ({
    pos: row.id,
    text: `${row.type}: ${row.title}\n${row.narrative}\nfiles: ${row.files}\nconcepts: ${row.concepts}`,
    created: row.ts,
    session: row.session,
  }))),
});

registerMemSource({
  kind: 'summary',
  list: observationRefs,
  read: (ref) => withEvents(ref, (db) => summaryRows(db, OBSERVATION_LIMIT).map((row) => ({
    pos: row.id,
    text: `investigated: ${row.investigated}\nlearned: ${row.learned}\ncompleted: ${row.completed}\nnotes: ${row.notes}`,
    created: row.ts,
    session: row.session,
  }))),
});

/** The `mem-v2` index under the OMC state root of a project. Null when the FTS engine is unavailable. */
export function openMemStore(projectRoot: string): FtsStore | null {
  const stateRoot = getOmcRoot(projectRoot);
  removeLegacyIndex(stateRoot);
  return openStore(INDEX_NAME, { stateRoot, retentionDays: null });
}

function statOrNull(file: string): Stats | null {
  try {
    return statSync(file);
  } catch {
    return null;
  }
}

// The state of a reference: the size and modification time of the file. The events database runs in WAL mode, where a write
// lands in the -wal file until a checkpoint, so the -wal file is part of the state too.
function stateOf(ref: string, stat: Stats): string {
  const wal = statOrNull(`${ref}-wal`);
  return JSON.stringify({ mtimeMs: stat.mtimeMs, size: stat.size, wal: wal ? { mtimeMs: wal.mtimeMs, size: wal.size } : null });
}

/**
 * Indexes the transcripts of a project and the rows of its registered sources. A file whose state (size and modification
 * time, and those of its -wal file) did not change since the last pass is skipped; any other file has its rows replaced,
 * so rows that no longer belong to the project are removed. Returns the number of rows that were added or changed (0 when
 * the index is off).
 */
export function indexMemSources(store: FtsStore | null, projectRoot: string): number {
  if (!store) return 0;
  const kind = kindOf(projectRoot);
  const roots = currentProjectRootsOf(projectRoot, projectRoot);
  let added = 0;
  for (const target of buildCurrentProjectTargets(projectRoot)) {
    if (!TRANSCRIPT_TARGETS.has(target.sourceType)) continue;
    const ref = target.filePath;
    let stat: Stats;
    try {
      stat = statSync(ref);
    } catch {
      continue;
    }
    const stateKey = `${STATE_PREFIX}${kind}:${ref}`;
    const state = JSON.stringify({ mtimeMs: stat.mtimeMs, size: stat.size });
    if (getMeta(store, stateKey) === state) continue;
    let rows: MemRow[];
    try {
      rows = readTranscript(ref, roots);
    } catch {
      continue;
    }
    const result = upsert(store, kind, ref, rows.map((row) => ({
      key: rowId(kind, ref, row.pos),
      pos: row.pos,
      text: row.text,
      created: row.created,
      session: row.session,
    })));
    // A damaged index was replaced by an empty one: no state is written, so the next pass reads this file again.
    if (result === null) continue;
    added += result.added;
    setMeta(store, stateKey, state);
  }
  for (const source of sources.values()) {
    for (const ref of source.list(projectRoot)) {
      let stat: Stats;
      try {
        stat = statSync(ref);
      } catch {
        continue;
      }
      const stateKey = `source:${source.kind}:${ref}`;
      const state = stateOf(ref, stat);
      if (getMeta(store, stateKey) === state) continue;
      let rows: MemRow[];
      try {
        rows = source.read(ref);
      } catch {
        continue;
      }
      const result = upsert(store, source.kind, ref, rows.map((row) => ({
        key: rowId(source.kind, ref, row.pos),
        pos: row.pos,
        text: row.text,
        created: row.created,
        session: row.session,
      })));
      // A damaged index was replaced by an empty one: no state is written, so the next pass reads this file again.
      if (result === null) continue;
      added += result.added;
      setMeta(store, stateKey, state);
    }
  }
  return added;
}

/** The first 80 characters of a row, with whitespace compacted. */
export function titleOf(text: string): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, TITLE_CHARS).join('');
}

function entryOf(row: Row): MemEntry {
  return { id: row.key, kind: row.kind, created: row.created, session: row.session, text: row.text };
}

export interface MemSearchOptions {
  query: string;
  /** The kind to search; default the project's transcript kind. */
  kind?: string;
  /** Keep rows created at or after this time, in milliseconds. */
  since?: number;
  /** 1..20, default 10. */
  limit?: number;
}

/** The rows of the project that match the query, best first, one per row id. */
export function searchMem(store: FtsStore | null, projectRoot: string, options: MemSearchOptions): MemHit[] {
  const limit = options.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new TypeError('limit must be 1..20');
  const hits = search(store, options.query, {
    limit: SEARCH_CANDIDATES,
    kind: options.kind ?? kindOf(projectRoot),
    since: options.since ?? null,
    perSource: true,
  });
  const out: MemHit[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (hit.key === null || seen.has(hit.key)) continue;
    seen.add(hit.key);
    const row = getRow(store, hit.key);
    if (!row || !belongsToProject(row, projectRoot)) continue;
    out.push({ id: row.key, kind: row.kind, created: row.created, session: row.session, title: titleOf(row.text) });
    if (out.length === limit) break;
  }
  return out;
}

/**
 * The row of the project with this id and up to `before` and `after` rows of the same reference around it, in time order.
 * Null for an unknown id and for a row of another project.
 */
export function timelineMem(
  store: FtsStore | null,
  projectRoot: string,
  id: string,
  options: { before?: number; after?: number } = {},
): MemEntry[] | null {
  const rows = neighbors(store, id, { before: options.before ?? 0, after: options.after ?? 0 });
  if (rows === null) return null;
  const target = rows.find((row) => row.key === id);
  if (!target || !belongsToProject(target, projectRoot)) return null;
  return rows.map(entryOf);
}

/** The whole row of the project with this id, or null (also for a row of another project). */
export function getMem(store: FtsStore | null, projectRoot: string, id: string): MemEntry | null {
  const row = getRow(store, id);
  return row && belongsToProject(row, projectRoot) ? entryOf(row) : null;
}
