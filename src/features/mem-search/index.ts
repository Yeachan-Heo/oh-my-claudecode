/**
 * The mem index behind the mem tools: the prior transcripts of one project, indexed into the `mem-v2` FTS store, and, with
 * OMC_OBSERVATIONS=1 the observations of the project's events database, and its summaries with OMC_OBSERVATIONS=1 or OMC_MEMORY=1. A row is read back by a 10-character id: the first 10 hex digits of the SHA-1 of `<kind>:<reference>:<position>`. The kind names the project
 * (a hash of its root), so projects that share one index file never see each other's rows: the id, the state key and every
 * read carry it. Observation and summary rows have the kinds `observation` and `summary`: they come from the events database
 * in the events database of the project's memory location under OMC_MEMORY=1 (otherwise under its OMC state root), and the ids the
 * session start index shows name them. A refused memory location has no events: none is read. Only transcript rows whose
 * working directory (`cwd`) lies inside the project's roots are indexed. With OMC_PRIVATE_TAGS=1 the private blocks of a row
 * are removed, and secrets are masked, before a row is stored. A session that was ever switched off-record (offRecordEverSync, the
 * rule session_search follows) is left out: its rows are not indexed, a pass that finds it removes the rows it indexed earlier,
 * and the readers skip its rows. Under OMC_MEMORY=1 the archived transcripts are indexed too, and the summaries and extracts (kind
 * `extract`) belong to the project by the checkout of their session record, so they need no transcript. Under OMC_MEMORY=1 a
 * transcript row is read back only while its file exists, and an archive copy is left out while a live transcript of its session exists.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, type Stats } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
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
import { autoMemoryEnabled } from '../../../scripts/lib/auto-memory-store.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import {
  closeEvents,
  eventsDbPath,
  observationRows,
  observationsOn,
  openEventsFile,
  sessionSummaryRows,
  type EventsDb,
} from '../../../scripts/lib/observation-store.mjs';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { getOmcRoot, getWorktreeRoot, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { sessionIdentity, type SessionTarget } from '../session-artifacts.js';
import {
  AUTO_EXTRACT_LABEL,
  buildArchiveTargets,
  buildCurrentProjectTargets,
  currentProjectRootsOf,
  eventsDbShared,
  extractTranscriptTexts,
  isWithinProject,
  offRecordChecker,
} from '../session-history-search/index.js';

/** A row as it is read from its source. `pos` orders the rows of one reference (a transcript line, or a database row id). */
interface MemRow {
  pos: number;
  text: string;
  /** Row time in milliseconds. */
  created: number;
  session: string | null;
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
// v5: the state also lists the sessions a read left out, so a session that is on record again brings its rows back on the next
// pass. A state of an earlier version has another key, so its files are read again.
const STATE_PREFIX = 'transcript-state:v5:';
const TITLE_CHARS = 80;
const SEARCH_CANDIDATES = 50;
const TRANSCRIPT_TARGETS = new Set(['project-transcript', 'legacy-transcript']);
const EVENT_KINDS = new Set(['observation', 'summary', 'extract']);
// The most observation rows, and the most sessions of summaries, that one index pass reads from the events database.
const OBSERVATION_LIMIT = 100000;
// The most session records of summaries that a search keeps, as projectSummaryRowsOf (session-history-search) does.
const SUMMARY_LIMIT = 1000;
const ARCHIVE_SUFFIX = '.jsonl.gz';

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

function privateTagsOn(): boolean {
  return process.env.OMC_PRIVATE_TAGS === '1';
}

/** The text a row keeps: without its <private> blocks when OMC_PRIVATE_TAGS=1, and with its secrets masked. */
function indexedText(text: string): string {
  return maskSecrets(privateTagsOn() ? stripPrivate(text) : text);
}

function readTranscript(target: SessionTarget, roots: string[]): MemRow[] {
  const fallback = Math.floor(statSync(target.filePath).mtimeMs);
  const rows: MemRow[] = [];
  // An archived transcript is gzip-compressed.
  const content = target.filePath.endsWith('.gz') ? gunzipSync(readFileSync(target.filePath)).toString('utf-8') : readFileSync(target.filePath, 'utf-8');
  content.split('\n').forEach((raw, index) => {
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
    // A row that holds only private text keeps nothing: it is not indexed.
    const text = indexedText(texts.join('\n'));
    if (text.trim() === '') return;
    const time = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    rows.push({
      pos: index + 1,
      text,
      created: Number.isFinite(time) ? time : fallback,
      session: sessionIdentity(target, entry)?.sessionId ?? null,
    });
  });
  return rows;
}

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

/**
 * The .omc whose events database the observations, summaries and extracts are read from: the memory location under OMC_MEMORY=1, where
 * the observer and the hooks write them, and the OMC state root otherwise. Null when the memory location is refused.
 */
function eventsOmcRootOf(projectRoot: string): string | null {
  if (!memorySwitch('memory', process.env)) return getOmcRoot(projectRoot);
  const location = resolveMemoryLocation(projectRoot, process.env);
  return location.ok ? location.omcRoot : null;
}

// The state of a reference: the size and modification time of the file, and whether OMC_PRIVATE_TAGS=1 was set when its rows were
// read, so switching it on reads the rows again. The events database runs in WAL mode, where a write lands in the -wal file
// until a checkpoint, so the -wal file is part of the state too.
function stateOf(ref: string, stat: Stats): string {
  let wal: Stats | null = null;
  try {
    wal = statSync(`${ref}-wal`);
  } catch {
    wal = null;
  }
  return JSON.stringify({
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    wal: wal ? { mtimeMs: wal.mtimeMs, size: wal.size } : null,
    privateTags: privateTagsOn(),
  });
}

// The state a reference is stored with: its file state, the sessions whose rows it kept when it was last read, and the sessions
// it left out then (off-record at that time).
interface RefState {
  file: string;
  sessions: string[];
  left: string[];
}

function storedStateOf(value: string | null): RefState | null {
  if (value === null) return null;
  try {
    return JSON.parse(value) as RefState;
  } catch {
    return null;
  }
}

// Indexes one reference under a row kind, unless its file did not change and no session changed its off-record status since the
// last read. A kept session that is off-record now loses its rows; a left-out session that is on record now brings them back, so a
// session whose marker was unreadable for a while is read again once the marker can be read. Rows of a session that is off-record
// are left out, so a read removes the rows indexed before the switch. Returns the number of rows added or changed.
function indexReference(store: FtsStore, kind: string, ref: string, read: () => MemRow[]): number {
  let stat: Stats;
  try {
    stat = statSync(ref);
  } catch {
    return 0;
  }
  const stateKey = `${STATE_PREFIX}${kind}:${ref}`;
  const file = stateOf(ref, stat);
  const leftOut = offRecordChecker();
  const stored = storedStateOf(getMeta(store, stateKey));
  if (
    stored !== null &&
    stored.file === file &&
    !stored.sessions.some((session) => leftOut(session)) &&
    !stored.left.some((session) => !leftOut(session))
  ) return 0;
  let rows: MemRow[];
  try {
    rows = read();
  } catch {
    return 0;
  }
  const kept = rows.filter((row) => !leftOut(row.session));
  const result = upsert(store, kind, ref, kept.map((row) => ({
    key: rowId(kind, ref, row.pos),
    pos: row.pos,
    text: row.text,
    created: row.created,
    session: row.session,
  })));
  // A damaged index was replaced by an empty one: no state is written, so the next pass reads this file again.
  if (result === null) return 0;
  const sessions = [...new Set(kept.map((row) => row.session).filter((session): session is string => session !== null))];
  const left = [...new Set(rows.map((row) => row.session).filter((session): session is string => session !== null && leftOut(session)))];
  const state: RefState = { file, sessions, left };
  setMeta(store, stateKey, JSON.stringify(state));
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
  text: indexedText(`${row.type}: ${row.title}\n${row.narrative}\nfiles: ${row.files}\nconcepts: ${row.concepts}`),
  created: row.ts,
  session: row.session,
}));

// The observer batches of every session, as rows of the `summary` kind.
const summaryMemRows = (db: EventsDb): MemRow[] => sessionSummaryRows(db, { limit: OBSERVATION_LIMIT }).flatMap((record) => record.batches.map((row) => ({
  pos: row.id,
  text: indexedText(`investigated: ${row.investigated}\nlearned: ${row.learned}\ncompleted: ${row.completed}\nnotes: ${row.notes}`),
  created: row.ts,
  session: record.session,
})));

// The extract of every session that has one, as rows of the `extract` kind. The label comes first, so the row says it was generated automatically.
const extractMemRows = (db: EventsDb): MemRow[] => sessionSummaryRows(db, { limit: OBSERVATION_LIMIT })
  .filter((record) => record.extract !== '')
  .map((record) => ({
    pos: record.id,
    text: indexedText(`${AUTO_EXTRACT_LABEL}\n${record.extract}`),
    created: record.ts,
    session: record.session,
  }));

/**
 * Indexes the transcripts of a project, its observations (OMC_OBSERVATIONS=1) and its summaries (OMC_OBSERVATIONS=1 or OMC_MEMORY=1). Under
 * OMC_MEMORY=1 the archived transcripts of the project are indexed too (a session with a live transcript is read from that one), and its
 * extracts. The events are read from the memory location (eventsOmcRootOf), whose row ids the hooks name too; the FTS index stays in the
 * state root. A file whose size and modification time (and those of its -wal file) did not change since the last pass is skipped; any other
 * file has its rows replaced, so rows that no longer belong to the project are removed. Returns the number of rows that were added or
 * changed (0 when the index is off).
 */
export function indexMemSources(store: FtsStore | null, projectRoot: string): number {
  if (!store) return 0;
  const kind = kindOf(projectRoot);
  const roots = currentProjectRootsOf(projectRoot, projectRoot);
  const memoryOn = memorySwitch('memory', process.env);
  let added = 0;
  const live = buildCurrentProjectTargets(projectRoot);
  for (const target of live) {
    if (!TRANSCRIPT_TARGETS.has(target.sourceType)) continue;
    added += indexReference(store, kind, target.filePath, () => readTranscript(target, roots));
  }
  if (memoryOn) {
    const liveIds = liveTranscriptIds(live);
    for (const target of buildArchiveTargets(roots)) {
      if (liveIds.has(basename(target.filePath, ARCHIVE_SUFFIX))) continue;
      added += indexReference(store, kind, target.filePath, () => readTranscript(target, roots));
    }
  }
  // Summaries are indexed under OMC_MEMORY=1 as well, as recall_search reads them then; observations need OMC_OBSERVATIONS=1.
  const eventsRoot = observationsOn(process.env) || memoryOn ? eventsOmcRootOf(projectRoot) : null;
  const events = eventsRoot === null ? null : eventsDbPath(eventsRoot);
  if (events !== null && existsSync(events)) {
    if (observationsOn(process.env)) added += indexReference(store, 'observation', events, () => readEvents(events, observationMemRows));
    added += indexReference(store, 'summary', events, () => readEvents(events, summaryMemRows));
    if (memoryOn) added += indexReference(store, 'extract', events, () => readEvents(events, extractMemRows));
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
  /**
   * `observation` or `summary` (the summaries and the extracts). Default: the project's transcripts, and under OMC_MEMORY=1 those with
   * its summaries and extracts.
   */
  kind?: 'observation' | 'summary';
  /** Keep rows created at or after this time, in milliseconds. */
  since?: number;
  /** 1..20, default 10. */
  limit?: number;
}

/**
 * The rows of the project that match the query, best first, one per row id (see projectRowFilter). The filter runs on the pool
 * that search returns: at most SEARCH_CANDIDATES (50) best sources across both tables. Rows of other projects in that pool
 * take no slot of the result, but they can push this project's own rows out of the pool, so the result may hold fewer than
 * `limit` rows.
 */
export function searchMem(store: FtsStore | null, projectRoot: string, options: MemSearchOptions): MemHit[] {
  const limit = options.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new TypeError('limit must be 1..20');
  if (!store) return [];
  const kinds = kindsOf(projectRoot, options.kind);
  const hits = search(store, options.query, {
    limit: SEARCH_CANDIDATES,
    kind: kinds.length === 1 ? kinds[0] : null,
    since: options.since ?? null,
    perSource: true,
  });
  const ownRow = projectRowFilter(store, projectRoot);
  const out: MemHit[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (hit.key === null || seen.has(hit.key)) continue;
    seen.add(hit.key);
    const row = getRow(store, hit.key);
    if (!row || !kinds.includes(row.kind) || !ownRow(row)) continue;
    out.push({ id: row.key, kind: row.kind, created: row.created, session: row.session, title: titleOf(row.text) });
    if (out.length === limit) break;
  }
  return out;
}

/**
 * The row kinds a search reads. Without OMC_MEMORY=1: the transcripts of the project, or the layer asked for. With it: the layer asked for, or
 * by default the transcripts with the summaries and the extracts, so mem_search finds the sessions that session_search finds.
 */
function kindsOf(projectRoot: string, layer: MemSearchOptions['kind']): string[] {
  if (layer === 'observation') return ['observation'];
  if (!memorySwitch('memory', process.env)) return [layer === 'summary' ? 'summary' : kindOf(projectRoot)];
  if (layer === 'summary') return ['summary', 'extract'];
  return [kindOf(projectRoot), 'summary', 'extract'];
}

/** The session ids of the live transcripts among some targets: an archive copy of one of them is the same session. */
function liveTranscriptIds(targets: SessionTarget[]): Set<string> {
  return new Set(targets.filter((target) => TRANSCRIPT_TARGETS.has(target.sourceType)).map((target) => basename(target.filePath, '.jsonl')));
}

/**
 * Whether the file of a transcript row is gone. Only a missing file counts: another error (say, a folder that cannot be read) may
 * pass, so the row stays. `known` keeps the answer for each file of one filter.
 */
function transcriptGone(ref: string, known: Map<string, boolean>): boolean {
  const cached = known.get(ref);
  if (cached !== undefined) return cached;
  let gone = false;
  try {
    statSync(ref);
  } catch (error) {
    gone = (error as { code?: unknown }).code === 'ENOENT';
  }
  known.set(ref, gone);
  return gone;
}

/**
 * The one decision on whether an indexed row belongs to the project. A transcript row does when it carries the project's kind.
 * Under OMC_MEMORY=1 it also needs its file: a deleted transcript's row is left out before a result limit is applied, and an archive
 * copy is left out while a live transcript of its session exists, so a moved or restored transcript is found once.
 * A row of a session that was ever switched off-record never does: session_search leaves that session out too.
 * In the project's own OMC state directory every observation and summary row does, also one that `omc memory import` brought
 * from another machine. Outside git and outside a workspace there is no own directory: every such folder shares the events
 * database under `$OMC_STATE_DIR/non-git` or `~/.omc`, so there a row belongs to the project only when the index holds a
 * transcript row of its session for this project. The events root (eventsOmcRootOf) is resolved once per filter: it can run git, and a
 * refused memory location has none, so no event row belongs to the project then.
 */
function projectRowFilter(store: FtsStore, projectRoot: string): (row: Row) => boolean {
  const kind = kindOf(projectRoot);
  const leftOut = offRecordChecker();
  const memoryOn = memorySwitch('memory', process.env);
  const events = eventsOmcRootOf(projectRoot);
  let shared: boolean | undefined;
  let scoped: Set<string> | undefined;
  let extractsOn: boolean | undefined;
  let liveIds: Set<string> | undefined;
  const gone = new Map<string, boolean>();
  return (row) => {
    if (leftOut(row.session)) return false;
    if (row.kind === kind) {
      if (!memoryOn) return true;
      if (transcriptGone(row.ref, gone)) return false;
      if (!row.ref.endsWith(ARCHIVE_SUFFIX)) return true;
      if (liveIds === undefined) liveIds = liveTranscriptIds(buildCurrentProjectTargets(projectRoot));
      return !liveIds.has(basename(row.ref, ARCHIVE_SUFFIX));
    }
    if (!EVENT_KINDS.has(row.kind) || events === null) return false;
    if (row.kind === 'extract' && !memoryOn) return false;
    if (memoryOn && row.kind !== 'observation') {
      // Under OMC_MEMORY=1 a summary or an extract belongs to the project by the checkout of its session record (summarySessionsOf),
      // so it needs no transcript; an extract also needs the autonomous memory to be on for the project.
      if (extractsOn === undefined && row.kind === 'extract') extractsOn = autoMemoryEnabled(process.env, projectRoot);
      if (row.kind === 'extract' && !extractsOn) return false;
      if (scoped === undefined) scoped = summarySessionsOf(events, projectRoot, leftOut);
      return row.session !== null && scoped.has(row.session);
    }
    if (shared === undefined) shared = eventsDbShared(projectRoot);
    return !shared || (row.session !== null && hasSource(store, { session: row.session, kind }));
  };
}

/**
 * The sessions whose summary records belong to the project, read from the events database under `eventsRoot` (OMC_MEMORY=1). The rule is
 * the one of projectSummaryRowsOf, which reads the state root instead: a record belongs when its checkout lies in the project's roots, or it
 * has no checkout and the database is not shared (eventsDbShared). The off-record rule and the limit are the same.
 */
function summarySessionsOf(eventsRoot: string, projectRoot: string, isOff: (session: string) => boolean): Set<string> {
  const file = eventsDbPath(eventsRoot);
  if (!existsSync(file)) return new Set();
  const db = openEventsFile(file, { create: false });
  if (!db) return new Set();
  try {
    const roots = currentProjectRootsOf(projectRoot, projectRoot);
    const owned = !eventsDbShared(projectRoot);
    const records = sessionSummaryRows(db, { limit: Infinity, isOff })
      .filter((record) => (record.checkout === '' ? owned : isWithinProject(record.checkout, roots)))
      .slice(0, SUMMARY_LIMIT);
    return new Set(records.map((record) => record.session));
  } finally {
    closeEvents(db);
  }
}

/**
 * The row of the project with this id and up to `before` and `after` rows of the same reference around it, in time order.
 * Null for an unknown id, for a row of another project and for a row of an off-record session.
 */
export function timelineMem(
  store: FtsStore | null,
  projectRoot: string,
  id: string,
  options: { before?: number; after?: number } = {},
): MemEntry[] | null {
  if (!store) return null;
  const rows = neighbors(store, id, { before: options.before ?? 0, after: options.after ?? 0 });
  const anchor = rows?.find((row) => row.key === id);
  const ownRow = projectRowFilter(store, projectRoot);
  if (rows === null || !anchor || !ownRow(anchor)) return null;
  // The neighbours share the reference of the anchor, but an observation's neighbours can belong to other sessions: each is checked.
  return rows.filter(ownRow).map(entryOf);
}

/** The whole row of the project with this id, or null (also for a row of another project or of an off-record session). */
export function getMem(store: FtsStore | null, projectRoot: string, id: string): MemEntry | null {
  if (!store) return null;
  const row = getRow(store, id);
  return row && projectRowFilter(store, projectRoot)(row) ? entryOf(row) : null;
}
