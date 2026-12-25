/**
 * The observation timeline of a file for the full-read gate (OMC_READ_GATE_HISTORY=1, which needs OMC_OBSERVATIONS=1). A full
 * Read of a large file is warned or denied with the observations that name the file, newest first, and a mem_get line that
 * reads them whole. Behaviour idea from claude-mem (Apache-2.0, docs/public/file-read-gate.mdx); the code is written here.
 *
 * Every lookup is read-only and fails open: no switch, no store, a slow query or a file that changed after its newest
 * observation gives null, and the read goes on as before.
 */
import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeEvents, eventsDbPath, memRowId, observationRowsForFile, observationsOn, openEvents, projectMemRowId } from './observation-store.mjs';

export const HISTORY_ROWS = 15;
export const HISTORY_BUDGET_MS = 300;
// mem_get reads at most this many ids in one call.
export const POINTER_IDS = 10;
// Bytes of a warning or a denial, and of a context line for a smaller file.
export const HISTORY_BLOCK_BYTES = 2000;
export const HISTORY_CONTEXT_BYTES = 1400;
const TITLE_CHARS = 120;
const HEADING = 'Observations of this file (newest first):';
const SHOWN_FILE = 'read-history-shown.json';
const SHOWN_RETENTION_MS = 7 * 24 * 3600 * 1000;
// Room kept for the mem_get line, which lists up to POINTER_IDS ids of 12 bytes each.
const POINTER_RESERVE_BYTES = 200;

/** Whether the timeline is on: OMC_READ_GATE_HISTORY=1 and the observation store is on (OMC_OBSERVATIONS=1). */
export function readGateHistoryOn(env = process.env) {
  return String(env.OMC_READ_GATE_HISTORY ?? '').trim() === '1' && observationsOn(env);
}

/**
 * The observations of one file, newest first, as `{ id, ts, type, title }`; `id` is the mem id that mem_get reads. Null when
 * the timeline is off, the store is missing or unusable, the lookup takes longer than HISTORY_BUDGET_MS, there is no
 * observation of the file, or the file changed after its newest observation (the timeline would be out of date). `projectRoot`
 * scopes the mem ids to one project.
 */
export function fileObservationRows({ omcRoot, absolutePath, env = process.env, projectRoot = null }) {
  if (!readGateHistoryOn(env)) return null;
  let file;
  let mtimeMs;
  try {
    file = realpathSync(absolutePath);
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return null;
  }
  let db = null;
  try {
    db = openEvents(omcRoot, { create: false });
    if (!db) return null;
    const started = performance.now();
    const rows = observationRowsForFile(db, file, HISTORY_ROWS);
    // better-sqlite3 runs synchronously and cannot be interrupted, so a late answer is discarded instead.
    if (performance.now() - started > HISTORY_BUDGET_MS) return null;
    if (rows.length === 0 || mtimeMs > rows[0].ts) return null;
    const reference = eventsDbPath(omcRoot);
    return rows.map((row) => ({
      id: projectRoot
        ? projectMemRowId(projectRoot, 'observation', reference, row.id)
        : memRowId('observation', reference, row.id),
      ts: row.ts,
      type: row.type,
      title: row.title,
    }));
  } catch {
    return null;
  } finally {
    closeEvents(db);
  }
}

/**
 * The timeline as text: a heading, one line per row (rows newest first, as given) and a line that names mem_get with the ids
 * shown. The text stays within `maxBytes`; rows that do not fit are left out. Null when no row fits.
 */
export function timelineText(rows, maxBytes) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const lines = [];
  let bytes = Buffer.byteLength(HEADING) + POINTER_RESERVE_BYTES;
  for (const row of rows) {
    if (lines.length === POINTER_IDS) break;
    const title = String(row.title).replace(/\s+/g, ' ').slice(0, TITLE_CHARS);
    const line = `- ${new Date(row.ts).toISOString()} | ${row.type} | ${title} | ${row.id}`;
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > maxBytes) break;
    bytes += size;
    lines.push(line);
  }
  if (lines.length === 0) return null;
  const ids = rows.slice(0, lines.length).map((row) => `"${row.id}"`);
  return [HEADING, ...lines, `Read them whole with mem_get ids=[${ids.join(', ')}].`].join('\n');
}

function shownKey(sessionId, file) {
  return `${sessionId}\n${file}`;
}

function loadShown(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, SHOWN_FILE), 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Whether the timeline of a file was already added to this session's context (the marker lives in the state directory). */
export function shownInSession(stateDir, sessionId, file) {
  if (!stateDir) return false;
  return Object.hasOwn(loadShown(stateDir), shownKey(sessionId, file));
}

/**
 * Records that the timeline of a file was added to a session. Markers older than a week are dropped. A failed write fails open:
 * the next read of the file may add the timeline again.
 */
export function markShownInSession(stateDir, sessionId, file) {
  if (!stateDir) return;
  const now = Date.now();
  const next = {};
  for (const [key, ts] of Object.entries(loadShown(stateDir))) {
    if (typeof ts === 'number' && now - ts < SHOWN_RETENTION_MS) next[key] = ts;
  }
  next[shownKey(sessionId, file)] = now;
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, SHOWN_FILE), JSON.stringify(next));
  } catch {
    // Fail open by design: see above.
  }
}
