/**
 * The mem index behind the mem tools: the prior transcripts of one project, indexed into the `mem` FTS store. A row is read
 * back by a 10-character id: the first 10 hex digits of the SHA-1 of `<reference>:<position>`. Only rows whose working
 * directory (`cwd`) lies inside the project are indexed. Secrets are masked before a row is stored.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync, type Stats } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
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
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { buildCurrentProjectTargets, extractTranscriptTexts } from '../session-history-search/index.js';

/** A row as the transcript reader returns it. `pos` orders the rows of one transcript file. */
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

const KIND = 'transcript';
// v2: rows whose cwd lies outside the project are not indexed. A state written by an earlier version has another key, so
// every transcript is read again and its rows are replaced.
const STATE_PREFIX = 'transcript-state:v2:';
const TITLE_CHARS = 80;
const SEARCH_CANDIDATES = 50;
const TRANSCRIPT_TARGETS = new Set(['project-transcript', 'legacy-transcript']);

function rowId(ref: string, pos: number): string {
  return createHash('sha1').update(`${KIND}:${ref}:${pos}`).digest('hex').slice(0, 10);
}

/** The cwd rule of the current-project search, over the project root alone: the cwd is the root or lies inside it. */
function isInProject(cwd: unknown, projectRoot: string): boolean {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return false;
  const rel = relative(projectRoot, resolve(cwd));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function readTranscript(ref: string, projectRoot: string): MemRow[] {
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
    if (!isInProject(entry.cwd, projectRoot)) return;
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

/** The `mem` index of a project, under the project's OMC state root. Null when the FTS engine is unavailable. */
export function openMemStore(projectRoot: string): FtsStore | null {
  return openStore('mem', { stateRoot: getOmcRoot(projectRoot), retentionDays: null });
}

/**
 * Indexes the transcripts of a project. A file whose size and modification time did not change since the last pass is
 * skipped; any other file has its rows replaced, so rows that no longer belong to the project are removed. Returns the
 * number of rows that were added or changed (0 when the index is off).
 */
export function indexMemSources(store: FtsStore | null, projectRoot: string): number {
  if (!store) return 0;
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
    const stateKey = `${STATE_PREFIX}${ref}`;
    const state = JSON.stringify({ mtimeMs: stat.mtimeMs, size: stat.size });
    if (getMeta(store, stateKey) === state) continue;
    let rows: MemRow[];
    try {
      rows = readTranscript(ref, projectRoot);
    } catch {
      continue;
    }
    const result = upsert(store, KIND, ref, rows.map((row) => ({
      key: rowId(ref, row.pos),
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
  /** Keep rows created at or after this time, in milliseconds. */
  since?: number;
  /** 1..20, default 10. */
  limit?: number;
}

/** The transcript rows that match the query, best first, one per row id. */
export function searchMem(store: FtsStore | null, options: MemSearchOptions): MemHit[] {
  const limit = options.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new TypeError('limit must be 1..20');
  const hits = search(store, options.query, {
    limit: SEARCH_CANDIDATES,
    kind: KIND,
    since: options.since ?? null,
  });
  const out: MemHit[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (hit.key === null || seen.has(hit.key)) continue;
    seen.add(hit.key);
    const row = getRow(store, hit.key);
    if (!row) continue;
    out.push({ id: row.key, kind: row.kind, created: row.created, session: row.session, title: titleOf(row.text) });
    if (out.length === limit) break;
  }
  return out;
}

/** The row with this id and up to `before` and `after` rows of the same reference around it, in time order. Null for an unknown id. */
export function timelineMem(store: FtsStore | null, id: string, options: { before?: number; after?: number } = {}): MemEntry[] | null {
  const rows = neighbors(store, id, { before: options.before ?? 0, after: options.after ?? 0 });
  return rows === null ? null : rows.map(entryOf);
}

/** The whole row with this id, or null. */
export function getMem(store: FtsStore | null, id: string): MemEntry | null {
  const row = getRow(store, id);
  return row ? entryOf(row) : null;
}
