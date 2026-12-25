/**
 * The mem index behind the mem tools: the prior transcripts, observations and summaries of one project, indexed into the
 * `mem-v2` FTS store. A row is read back by a 10-character id: the first 10 hex digits of the SHA-1 of
 * `<kind>:<reference>:<position>`. The kind names the project (a hash of its root), so projects that share one index file
 * never see each other's rows: the id, the state key and every read carry it. Only rows whose working directory (`cwd`) lies
 * inside the project's roots are indexed. Secrets are masked before a row is stored.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, type Stats } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  getMeta,
  getRow,
  hasSource,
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
  observationsOn,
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

/** A row as a source returns it. `pos` orders the rows of one reference. */
export interface MemRow {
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
  read(ref: string, projectRoot: string): MemRow[];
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
// The kinds of the observer rows; their events database lies under the project's own state root.
const OBSERVER_KINDS = new Set(['observation', 'summary']);
const SOURCE_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const sources = new Map<string, MemSource>();

/** Registers a kind of rows. A kind can be registered once. */
export function registerMemSource(source: MemSource): void {
  if (!SOURCE_KIND_PATTERN.test(source.kind)) throw new TypeError(`mem source kind must match ${SOURCE_KIND_PATTERN}: ${source.kind}`);
  if (sources.has(source.kind)) throw new Error(`mem source ${source.kind} is already registered`);
  sources.set(source.kind, source);
}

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

registerMemSource({
  kind: 'transcript',
  list: (projectRoot) => buildCurrentProjectTargets(projectRoot)
    .filter((target) => TRANSCRIPT_TARGETS.has(target.sourceType))
    .map((target) => target.filePath),
  read: (ref, projectRoot) => readTranscript(ref, currentProjectRootsOf(projectRoot, projectRoot)),
});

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
    text: maskSecrets(`${row.type}: ${row.title}\n${row.narrative}\nfiles: ${row.files}\nconcepts: ${row.concepts}`),
    created: row.ts,
    session: row.session,
  }))),
});

registerMemSource({
  kind: 'summary',
  list: observationRefs,
  read: (ref) => withEvents(ref, (db) => summaryRows(db, OBSERVATION_LIMIT).map((row) => ({
    pos: row.id,
    text: maskSecrets(`investigated: ${row.investigated}\nlearned: ${row.learned}\ncompleted: ${row.completed}\nnotes: ${row.notes}`),
    created: row.ts,
    session: row.session,
  }))),
});

// Removes the index file of the earlier version and its WAL and shared-memory companions. A missing file is not an error.
function removeLegacyIndex(stateRoot: string): void {
  const file = join(stateRoot, 'state', 'fts', `${LEGACY_INDEX_NAME}.db`);
  for (const path of [file, `${file}-wal`, `${file}-shm`]) rmSync(path, { force: true });
}

/** The `mem-v2` index under the OMC state root of a project. Null when the FTS engine is unavailable. */
export function openMemStore(projectRoot: string): FtsStore | null {
  const stateRoot = getOmcRoot(projectRoot);
  removeLegacyIndex(stateRoot);
  return openStore(INDEX_NAME, { stateRoot, retentionDays: null });
}

// The state of a reference: the size and modification time of the file. The events database runs in WAL mode, where a write
// lands in the -wal file until a checkpoint, so the -wal file is part of the state too.
function stateOf(ref: string, stat: Stats): string {
  let wal: Stats | null = null;
  try {
    wal = statSync(`${ref}-wal`);
  } catch {
    wal = null;
  }
  return JSON.stringify({ mtimeMs: stat.mtimeMs, size: stat.size, wal: wal ? { mtimeMs: wal.mtimeMs, size: wal.size } : null });
}

// Indexes one reference under a row kind, unless its state did not change. Returns the number of rows added or changed.
function indexReference(store: FtsStore, kind: string, ref: string, read: () => MemRow[]): number {
  let stat: Stats;
  try {
    stat = statSync(ref);
  } catch {
    return 0;
  }
  const stateKey = `${STATE_PREFIX}${kind}:${ref}`;
  const state = stateOf(ref, stat);
  if (getMeta(store, stateKey) === state) return 0;
  let rows: MemRow[];
  try {
    rows = read();
  } catch {
    return 0;
  }
  const result = upsert(store, kind, ref, rows.map((row) => ({
    key: rowId(kind, ref, row.pos),
    pos: row.pos,
    text: row.text,
    created: row.created,
    session: row.session,
  })));
  // A damaged index was replaced by an empty one: no state is written, so the next pass reads this file again.
  if (result === null) return 0;
  setMeta(store, stateKey, state);
  return result.added;
}

function readEvents(file: string, read: (db: EventsDb) => MemRow[]): MemRow[] {
  const db = openEventsFile(file, { create: false });
  if (!db) throw new Error('the events database is unavailable');
  try {
    return read(db);
  } finally {
    closeEvents(db);
  }
}

const observationMemRows = (db: EventsDb): MemRow[] => observationRows(db, OBSERVATION_LIMIT).map((row) => ({
  pos: row.id,
  text: `${row.type}: ${row.title}\n${row.narrative}\nfiles: ${row.files}\nconcepts: ${row.concepts}`,
  created: row.ts,
  session: row.session,
}));

const summaryMemRows = (db: EventsDb): MemRow[] => summaryRows(db, OBSERVATION_LIMIT).map((row) => ({
  pos: row.id,
  text: `investigated: ${row.investigated}\nlearned: ${row.learned}\ncompleted: ${row.completed}\nnotes: ${row.notes}`,
  created: row.ts,
  session: row.session,
}));

/**
 * Indexes the registered sources of a project. A reference whose state (size and modification time, and those of its -wal
 * file) did not change since the last pass is skipped; any other reference has its rows replaced, so rows that no longer
 * belong to the project are removed. Returns the number of rows that were added or changed (0 when the index is off).
 */
export function indexMemSources(store: FtsStore | null, projectRoot: string): number {
  if (!store) return 0;
  const projectKind = kindOf(projectRoot);
  let added = 0;
  for (const source of sources.values()) {
    // Transcripts are scoped by project kind; observations and summaries keep their own kinds (their event
    // database path scopes them to the project) so their ids match the observation index.
    const storageKind = source.kind === 'transcript' ? projectKind : source.kind;
    for (const ref of source.list(projectRoot)) {
      let stat: Stats;
      try {
        stat = statSync(ref);
      } catch {
        continue;
      }
      const stateKey = source.kind === 'transcript'
        ? `${STATE_PREFIX}${projectKind}:${ref}`
        : `source:${source.kind}:${ref}`;
      const state = stateOf(ref, stat);
      if (getMeta(store, stateKey) === state) continue;
      let rows: MemRow[];
      try {
        rows = source.read(ref, projectRoot);
      } catch {
        continue;
      }
      const result = upsert(store, storageKind, ref, rows.map((row) => ({
        key: rowId(storageKind, ref, row.pos),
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
  /** The kind to search, when the caller names one (legacy direct-store API). */
  kind?: string;
  /** Keep rows created at or after this time, in milliseconds. */
  since?: number;
  /** 1..20, default 10. */
  limit?: number;
}

/** The rows of a project that match the query, best first, one per row id. */
export function searchMem(store: FtsStore | null, projectRoot: string, options: MemSearchOptions): MemHit[];
/** The rows of a named kind that match the query, best first, one per row id. */
export function searchMem(store: FtsStore | null, options: MemSearchOptions): MemHit[];
export function searchMem(
  store: FtsStore | null,
  projectRootOrOptions: string | MemSearchOptions,
  maybeOptions?: MemSearchOptions,
): MemHit[] {
  const projectRoot = typeof projectRootOrOptions === 'string' ? projectRootOrOptions : null;
  const options = projectRoot === null ? projectRootOrOptions as MemSearchOptions : maybeOptions!;
  const limit = options.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new TypeError('limit must be 1..20');
  if (!store) return [];
  const hits = search(store, options.query, {
    limit: SEARCH_CANDIDATES,
    kind: options.kind ?? (projectRoot === null ? 'transcript' : kindOf(projectRoot)),
    since: options.since ?? null,
    perSource: true,
  });
  const out: MemHit[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (hit.key === null || seen.has(hit.key)) continue;
    seen.add(hit.key);
    const row = getRow(store, hit.key);
    if (!row || !isProjectRow(store, projectRoot, row)) continue;
    out.push({ id: row.key, kind: row.kind, created: row.created, session: row.session, title: titleOf(row.text) });
    if (out.length === limit) break;
  }
  return out;
}

/**
 * An observation or summary row has no project of its own. It belongs to the project whose transcripts hold its session: the
 * sources of that session include a transcript row of this project.
 */
export function ownsSession(store: FtsStore, projectRoot: string, session: string | null): boolean {
  if (session === null) return false;
  return hasSource(store, { session, kind: kindOf(projectRoot) });
}

// A transcript row of this project, or an observation or summary row of a session this project owns.
function isProjectRow(store: FtsStore, projectRoot: string, row: Row): boolean {
  if (row.kind === kindOf(projectRoot)) return true;
  return EVENT_KINDS.has(row.kind) && ownsSession(store, projectRoot, row.session);
}

/**
 * The row of the project with this id and up to `before` and `after` rows of the same reference around it, in time order.
 * Null for an unknown id and for a row of another project. The legacy two-argument form takes an id only.
 */
export function timelineMem(
  store: FtsStore | null,
  projectRoot: string,
  id: string,
  options?: { before?: number; after?: number },
): MemEntry[] | null;
export function timelineMem(
  store: FtsStore | null,
  id: string,
  options?: { before?: number; after?: number },
): MemEntry[] | null;
export function timelineMem(
  store: FtsStore | null,
  projectRootOrId: string,
  idOrOptions?: string | { before?: number; after?: number },
  maybeOptions?: { before?: number; after?: number },
): MemEntry[] | null {
  const hasProject = typeof idOrOptions === 'string';
  const projectRoot = hasProject ? projectRootOrId : null;
  const id = hasProject ? idOrOptions : projectRootOrId;
  const options = hasProject ? (maybeOptions ?? {}) : (idOrOptions ?? {});
  const rows = neighbors(store, id, { before: options.before ?? 0, after: options.after ?? 0 });
  if (rows === null) return null;
  const anchorKind = rows.find((row) => row.key === id)?.kind;
  if (projectRoot !== null && anchorKind !== kindOf(projectRoot) && !OBSERVER_KINDS.has(anchorKind ?? '')) return null;
  return rows.map(entryOf);
}

/** The whole row with this id, or null (also for a row of another project with a project root). */
export function getMem(store: FtsStore | null, projectRoot: string, id: string): MemEntry | null;
export function getMem(store: FtsStore | null, id: string): MemEntry | null;
export function getMem(store: FtsStore | null, projectRootOrId: string, maybeId?: string): MemEntry | null {
  const projectRoot = maybeId === undefined ? null : projectRootOrId;
  const id = maybeId === undefined ? projectRootOrId : maybeId;
  const row = getRow(store, id);
  if (!row) return null;
  if (projectRoot !== null && row.kind !== kindOf(projectRoot) && !OBSERVER_KINDS.has(row.kind)) return null;
  return entryOf(row);
}
