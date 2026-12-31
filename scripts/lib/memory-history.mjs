/**
 * History of the changes Claude Code makes to the memory files of a project (the *.md files of its memory directory).
 * Off unless OMC_MEMORY_HISTORY=1. The history lives in the global OMC state, under a key made from the real path of
 * the memory directory, so every worktree of a project shares one history. Files in that directory:
 *   index.json    size, mtime and skipped flag of each file as of the last record
 *   texts.json    the last known text of each tracked file
 *   changes.jsonl one row per recorded change
 *   pruned.json   the time of the last prune of changes.jsonl
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { lineHunks, maskModified } from './line-changes.mjs';
import { withStateFileLockSync } from './state-lock.mjs';

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const MAX_ROWS = 1000;
const MAX_HISTORY_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 1000;
const MAX_FILE_BYTES = 256 * 1024;
const DIR_MODE = 0o700;

export function memoryHistoryOn(env = process.env) {
  return env.OMC_MEMORY_HISTORY === '1';
}

// The real path of `path` as realpathSync.native spells it. For a path that does not exist yet, the real path of its
// nearest existing ancestor with the rest appended. Any other error gives null. Same rule as pre-tool-enforcer.mjs.
function realpathOfNearest(path) {
  const rest = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(current), ...rest);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

/** The history directory of `memoryDir`: keyed by the first 32 hex characters of the sha256 of its real path. */
export function historyDirOf(memoryDir) {
  const real = realpathOfNearest(memoryDir) ?? resolve(memoryDir);
  const key = createHash('sha256').update(real).digest('hex').slice(0, 32);
  return getGlobalOmcStatePath('claude-memory-history', key);
}

// The parsed JSON of a file, or null when the file is missing or does not parse.
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function isIndex(value) {
  if (!value || typeof value !== 'object' || value.version !== 1) return false;
  const files = value.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return false;
  return Object.values(files).every((entry) => entry && typeof entry.size === 'number' && typeof entry.mtimeMs === 'number');
}

// The tracked files of the index, or null when the index is missing or unusable.
function readIndex(dir) {
  const value = readJson(join(dir, 'index.json'));
  return isIndex(value) ? new Map(Object.entries(value.files)) : null;
}

// The last known text of each file. A missing or unusable texts.json leaves every file without a text.
function readTexts(dir) {
  const value = readJson(join(dir, 'texts.json'));
  const texts = new Map();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [name, text] of Object.entries(value)) if (typeof text === 'string') texts.set(name, text);
  }
  return texts;
}

// Every line of changes.jsonl. A line that is not a valid row is kept as it is and never dropped.
function readChangeLines(dir) {
  let raw;
  try {
    raw = readFileSync(join(dir, 'changes.jsonl'), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return raw.split('\n').filter((line) => line !== '').map((line) => ({ line, row: parseRow(line) }));
}

function parseRow(line) {
  try {
    const row = JSON.parse(line);
    const valid = row && typeof row === 'object' && typeof row.id === 'string' && typeof row.at === 'string'
      && Array.isArray(row.files) && Number.isFinite(Date.parse(row.at));
    return valid ? row : null;
  } catch {
    return null;
  }
}

/**
 * The valid rows of the history of `memoryDir` that are at most 90 days old at `now`, oldest first. Older rows are
 * left out here; pruneChanges removes them from disk.
 */
export function readChanges(memoryDir, now = Date.now()) {
  const cutoff = now - KEEP_MS;
  return readChangeLines(historyDirOf(memoryDir)).flatMap((entry) => (entry.row && Date.parse(entry.row.at) >= cutoff ? [entry.row] : []));
}

// The entries that are not older than 90 days at `now`. A line that is not a row is kept.
function withinKeep(entries, now) {
  const cutoff = now - KEEP_MS;
  return entries.filter((entry) => !entry.row || Date.parse(entry.row.at) >= cutoff);
}

// Rewrites changes.jsonl with the entries given, in order.
function writeChangeLines(dir, entries) {
  atomicWriteFileSync(join(dir, 'changes.jsonl'), entries.map((entry) => `${entry.line}\n`).join(''));
}

// Rewrites changes.jsonl with `rows` appended. Rows older than 90 days at `now` go first, then the oldest rows beyond
// MAX_ROWS or MAX_HISTORY_BYTES. Lines that are not rows stay where they are.
function storeChanges(dir, rows, now) {
  const entries = readChangeLines(dir).concat(rows.map((row) => ({ line: JSON.stringify(row), row })));
  const kept = withinKeep(entries, now);
  let count = kept.filter((entry) => entry.row).length;
  let bytes = kept.reduce((sum, entry) => sum + Buffer.byteLength(entry.line) + 1, 0);
  for (const entry of kept) {
    if (count <= MAX_ROWS && bytes <= MAX_HISTORY_BYTES) break;
    if (!entry.row) continue;
    entry.dropped = true;
    count -= 1;
    bytes -= Buffer.byteLength(entry.line) + 1;
  }
  writeChangeLines(dir, kept.filter((entry) => !entry.dropped));
}

// The time of the last prune recorded in pruned.json, or null when there is none.
function lastPruneAt(dir) {
  const value = readJson(join(dir, 'pruned.json'));
  return value && Number.isFinite(value.at) ? value.at : null;
}

// True when no prune is recorded yet, the record is in the future, or the last prune is a day old or more.
function pruneDue(dir, now) {
  const at = lastPruneAt(dir);
  return at === null || now < at || now - at >= PRUNE_EVERY_MS;
}

/**
 * Removes the rows older than 90 days at `now` from changes.jsonl, under the index lock, and records the time in
 * pruned.json. changes.jsonl is rewritten only when a row is removed. Lines that are not rows stay. Does nothing when
 * the history folder is missing.
 */
export function pruneChanges(memoryDir, now = Date.now()) {
  const dir = historyDirOf(memoryDir);
  if (!existsSync(dir)) return;
  withStateFileLockSync(join(dir, 'index.json'), () => pruneUnderLock(dir, now), false, 5, 200, 500, 1000);
}

function pruneUnderLock(dir, now) {
  const entries = readChangeLines(dir);
  const kept = withinKeep(entries, now);
  if (kept.length !== entries.length) writeChangeLines(dir, kept);
  atomicWriteFileSync(join(dir, 'pruned.json'), `${JSON.stringify({ at: now })}\n`);
}

function isMemoryName(name) {
  return name.endsWith('.md') && !name.startsWith('.');
}

// The stat of a regular file (a link is not one), or null.
function regularStat(path) {
  try {
    const st = lstatSync(path);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

// Lists the memory directory. `present` holds every entry name; `stats` the tracked files: regular *.md files that
// are not dot files, the first MAX_FILES by name. A file longer than MAX_FILE_BYTES is in `stats` with tooLarge set and is
// not read. Other present names keep their index entries.
function scanMemory(memoryDir) {
  let entries;
  try {
    entries = readdirSync(memoryDir, { withFileTypes: true });
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'missing' : 'error' };
  }
  const present = new Set(entries.map((entry) => entry.name));
  const names = entries
    .filter((entry) => entry.isFile() && isMemoryName(entry.name))
    .map((entry) => entry.name)
    .sort()
    .slice(0, MAX_FILES);
  const stats = new Map();
  for (const name of names) {
    const st = regularStat(join(memoryDir, name));
    if (st) stats.set(name, { size: st.size, mtimeMs: st.mtimeMs, tooLarge: st.size > MAX_FILE_BYTES });
  }
  return { status: 'ok', present, stats };
}

// The index entry of a file with the stat `st`. A file too large to read is kept with skipped set, so a later shrink
// is taken as the state of the file and not as a new file.
function entryOf(st) {
  return st.tooLarge ? { size: st.size, mtimeMs: st.mtimeMs, skipped: true } : { size: st.size, mtimeMs: st.mtimeMs };
}

function sameIndexEntry(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && (a.skipped === true) === (b.skipped === true);
}

// True when the index entry `old` describes the file with the stat `st`.
function sameEntry(old, st) {
  return sameIndexEntry(old, entryOf(st));
}

// True when the index and the listing disagree on the set of files, or on the size, mtime or skipped flag of one.
function differs(files, scan) {
  for (const name of files.keys()) if (!scan.present.has(name)) return true;
  for (const [name, st] of scan.stats) {
    const old = files.get(name);
    if (!old || !sameEntry(old, st)) return true;
  }
  return false;
}

// The raw text of a tracked file, or null when it cannot be read now.
function readRaw(memoryDir, name) {
  try {
    return readFileSync(join(memoryDir, name), 'utf8');
  } catch {
    return null;
  }
}

// The text the diffs compare: the modified line masked and CRLF read as LF.
function comparable(raw) {
  return maskModified(raw).text.replace(/\r\n/g, '\n');
}

// The change of one file between two comparable texts (null when a side is absent), or null when nothing differs.
function fileChange(name, before, after) {
  if (before === after) return null;
  if (before === null) return { name, kind: 'create', text: after };
  if (after === null) return { name, kind: 'delete', text: before };
  const hunks = lineHunks(before, after);
  return hunks.length > 0 ? { name, kind: 'edit', hunks } : null;
}

function sameFiles(a, b) {
  if (a.size !== b.size) return false;
  for (const [name, entry] of a) {
    const other = b.get(name);
    if (!other || !sameIndexEntry(other, entry)) return false;
  }
  return true;
}

function sameTexts(a, b) {
  if (a.size !== b.size) return false;
  for (const [name, text] of a) if (b.get(name) !== text) return false;
  return true;
}

function sortedEntries(map) {
  return Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)));
}

// Writes texts.json, then index.json, both atomically.
function saveState(dir, memoryDir, files, texts) {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  atomicWriteFileSync(join(dir, 'texts.json'), `${JSON.stringify(sortedEntries(texts), null, 2)}\n`);
  const index = { version: 1, memoryDir, files: sortedEntries(files) };
  atomicWriteFileSync(join(dir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
}

function pushChange(list, change) {
  if (change) list.push(change);
}

// True for { before, after } where each side is a string or null.
function isWrittenPair(value) {
  return value !== null && typeof value === 'object'
    && (value.before === null || typeof value.before === 'string')
    && (value.after === null || typeof value.after === 'string');
}

// The changes of a file outside the author's write, as one change so that a row names each file once: the change from
// the base to the author's before, then the change from the author's after to the disk. When both are edits their hunks
// are listed in that order, so undo runs them back in reverse. Any other mix gives the whole change from the base to the disk.
function outsideChange(name, base, ownBefore, ownAfter, disk) {
  const first = fileChange(name, base, ownBefore);
  const second = fileChange(name, ownAfter, disk);
  if (!first) return second;
  if (!second) return first;
  if (first.kind === 'edit' && second.kind === 'edit') return { name, kind: 'edit', hunks: [...first.hunks, ...second.hunks] };
  return fileChange(name, base, disk);
}

/**
 * The text a Write or Edit leaves in its file, from its tool input and the text before it: the content of a Write, or
 * `before` with old_string replaced by new_string (every occurrence with replace_all). The replacement is taken as it is.
 * undefined when that cannot be known: `before` is not a string, or old_string is empty or not in it.
 */
export function textAfterWrite(toolName, toolInput, before) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Write') return typeof input.content === 'string' ? input.content : undefined;
  if (toolName !== 'Edit' || typeof before !== 'string') return undefined;
  const oldString = input.old_string;
  const newString = input.new_string;
  if (typeof oldString !== 'string' || oldString === '' || typeof newString !== 'string' || !before.includes(oldString)) return undefined;
  return input.replace_all === true ? before.split(oldString).join(newString) : before.replace(oldString, () => newString);
}

/**
 * Records the changes made to `memoryDir` since the last record. Called from the hooks: when nothing changed it returns
 * after a stat of each file, without reading any text, and prunes changes.jsonl at most once a day. Otherwise it takes
 * the index lock and calls applyMemoryChanges. Writes nothing when the memory directory is gone but the index is still there.
 */
export function recordMemoryChanges(input) {
  const dir = historyDirOf(input.memoryDir);
  const scan = scanMemory(input.memoryDir);
  if (scan.status === 'error') return;
  const files = readIndex(dir);
  if (files && scan.status === 'missing') return;
  if (files && !differs(files, scan)) {
    const now = input.now ?? Date.now();
    if (pruneDue(dir, now)) pruneChanges(input.memoryDir, now);
    return;
  }
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  withStateFileLockSync(join(dir, 'index.json'), () => applyMemoryChanges(input), false, 5, 200, 500, 1000);
}

/**
 * The part of recordMemoryChanges that runs under the index lock. `own` maps a file name to the author's write: a pair
 * { before, after } of the file text right before and right after it (null for a file that did not exist), or just the
 * text before (string or null) when the text after is not known. Only a pair gives a certain row: the change before ->
 * after; the other changes of the file since the last record go to an uncertain row. Without a pair the whole change of
 * the file is uncertain. `event` is the event of the rows, `undoes` the id a row takes back. With no index yet, the current
 * state becomes the baseline and no row is written. A file too large to read is remembered as skipped; when it is back
 * under the limit its state is taken without a row. A corrupt index or texts.json counts as missing, so the baseline is
 * taken from the disk; corrupt rows in changes.jsonl are kept.
 */
export function applyMemoryChanges(input) {
  const { memoryDir, sessionId, event, undoes } = input;
  const own = input.own ?? {};
  const now = input.now ?? Date.now();
  const dir = historyDirOf(memoryDir);
  const scan = scanMemory(memoryDir);
  if (scan.status === 'error') return;
  const oldFiles = readIndex(dir);
  if (scan.status === 'missing') {
    if (!oldFiles) saveState(dir, memoryDir, new Map(), new Map());
    return;
  }
  const baseline = oldFiles === null;
  const oldTexts = readTexts(dir);
  const texts = new Map(oldTexts);
  const files = new Map(oldFiles ?? []);
  const names = [...new Set([...scan.stats.keys(), ...(oldFiles?.keys() ?? [])])].sort();
  const uncertain = [];
  const certain = [];
  for (const name of names) {
    if (scan.present.has(name) && !scan.stats.has(name)) continue;
    const st = scan.stats.get(name) ?? null;
    const old = oldFiles?.get(name) ?? null;
    if (st && old && sameEntry(old, st)) {
      if (!st.tooLarge && !texts.has(name)) {
        const raw = readRaw(memoryDir, name);
        if (raw !== null) texts.set(name, raw);
      }
      continue;
    }
    if (st?.tooLarge) {
      files.set(name, entryOf(st));
      texts.delete(name);
      continue;
    }
    const raw = st ? readRaw(memoryDir, name) : null;
    if (st && raw === null) continue;
    if (st) files.set(name, entryOf(st));
    else files.delete(name);
    if (raw === null) texts.delete(name);
    else texts.set(name, raw);
    // The baseline, and a file that was skipped as too large, get no row.
    if (baseline || old?.skipped) continue;
    const prev = oldTexts.get(name);
    const base = prev === undefined ? null : comparable(prev);
    const disk = raw === null ? null : comparable(raw);
    const pair = isWrittenPair(own[name]) ? own[name] : null;
    if (pair === null) {
      pushChange(uncertain, fileChange(name, base, disk));
      continue;
    }
    const ownBefore = pair.before === null ? null : comparable(pair.before);
    const ownAfter = pair.after === null ? null : comparable(pair.after);
    pushChange(certain, fileChange(name, ownBefore, ownAfter));
    pushChange(uncertain, outsideChange(name, base, ownBefore, ownAfter, disk));
  }
  const at = new Date(now).toISOString();
  const rows = [];
  if (uncertain.length > 0) {
    const uncertainEvent = event === 'undo' || event === 'relocate' ? 'cli' : event;
    rows.push({ id: randomBytes(4).toString('hex'), at, session: sessionId, certain: false, event: uncertainEvent, files: uncertain });
  }
  if (certain.length > 0) {
    const row = { id: randomBytes(4).toString('hex'), at, session: sessionId, certain: true, event };
    if (undoes !== undefined) row.undoes = undoes;
    row.files = certain;
    rows.push(row);
  }
  if (rows.length > 0) storeChanges(dir, rows, now);
  if (!baseline && rows.length === 0 && sameFiles(files, oldFiles) && sameTexts(texts, oldTexts)) return;
  saveState(dir, memoryDir, files, texts);
}
