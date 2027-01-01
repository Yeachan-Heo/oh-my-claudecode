/**
 * History of the changes Claude Code makes to the memory files of a project (the *.md files of its memory directory).
 * Off unless OMC_MEMORY_HISTORY=1. The history lives in the global OMC state, under a key made from the real path of
 * the memory directory, so every worktree of a project shares one history. Files in that directory:
 *   index.json    size, mtime, skipped flag and priorHash of each file as of the last record. priorHash is the sha256 of
 *                 the text before the last recorded change of the file (null for no text), absent when that is unknown.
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
export const MAX_FILE_BYTES = 256 * 1024;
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

// The prior hash of a file in the index: a sha256 hex string, null for no text, or absent when unknown.
function isPriorHash(value) {
  return value === undefined || value === null || (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
}

function isIndex(value) {
  if (!value || typeof value !== 'object' || value.version !== 1) return false;
  const files = value.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return false;
  return Object.values(files).every((entry) => entry && typeof entry.size === 'number' && typeof entry.mtimeMs === 'number' && isPriorHash(entry.priorHash));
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

// Rewrites changes.jsonl with `rows` appended, held to the limits. Rows older than 90 days are left to pruneChanges, which
// runs at most once a day.
function storeChanges(dir, rows) {
  writeChangeLines(dir, withinLimits(readChangeLines(dir).concat(rows.map((row) => ({ line: JSON.stringify(row), row })))));
}

// The entries held to the row count and the byte size limits: the oldest rows go first. Lines that are not rows stay where
// they are.
function withinLimits(entries) {
  let count = entries.filter((entry) => entry.row).length;
  let bytes = entries.reduce((sum, entry) => sum + Buffer.byteLength(entry.line) + 1, 0);
  const dropped = new Set();
  for (const entry of entries) {
    if (count <= MAX_ROWS && bytes <= MAX_HISTORY_BYTES) break;
    if (!entry.row) continue;
    dropped.add(entry);
    count -= 1;
    bytes -= Buffer.byteLength(entry.line) + 1;
  }
  return entries.filter((entry) => !dropped.has(entry));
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

/**
 * Merges the rows of the history of `oldMemoryDir` into the history of `newMemoryDir`, under the lock of the new history. A
 * row whose id the new history already has is skipped; the others are sorted with its rows by `at` (at the same time, the
 * new history's rows come first) and held to the same limits. Lines that are not rows of the new history stay first.
 * The old history is left as it is. Does nothing when the old history folder is missing. Throws when the lock is busy, so
 * the caller can report that nothing was merged.
 */
export function mergeHistory(oldMemoryDir, newMemoryDir) {
  const oldDir = historyDirOf(oldMemoryDir);
  if (!existsSync(oldDir)) return;
  const dir = historyDirOf(newMemoryDir);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const result = withStateFileLockSync(join(dir, 'index.json'), () => mergeUnderLock(oldDir, dir), true, 50, 2000, 3000, 10000);
  if (!result.acquired && result.callbackRan !== true) throw new Error(`the memory history of ${newMemoryDir} is busy; nothing was merged`);
}

// The merge of mergeHistory, run under the lock of the new history `dir`.
function mergeUnderLock(oldDir, dir) {
  const current = readChangeLines(dir);
  const seen = new Set(current.flatMap((entry) => (entry.row ? [entry.row.id] : [])));
  const incoming = readChangeLines(oldDir).filter((entry) => {
    if (!entry.row || seen.has(entry.row.id)) return false;
    seen.add(entry.row.id);
    return true;
  });
  if (incoming.length === 0) return;
  const rows = [...current, ...incoming].filter((entry) => entry.row).sort((a, b) => Date.parse(a.row.at) - Date.parse(b.row.at));
  writeChangeLines(dir, withinLimits([...current.filter((entry) => !entry.row), ...rows]));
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

// The index entry of a file with the stat `st` and the prior hash of its text (absent when unknown). A file too large to
// read is kept with skipped set, so a later shrink is taken as the state of the file and not as a new file.
function entryOf(st, priorHash) {
  const entry = st.tooLarge ? { size: st.size, mtimeMs: st.mtimeMs, skipped: true } : { size: st.size, mtimeMs: st.mtimeMs };
  if (priorHash !== undefined) entry.priorHash = priorHash;
  return entry;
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
    if (!other || !sameIndexEntry(other, entry) || other.priorHash !== entry.priorHash) return false;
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

// Adds the change of a file to a list of changes. A file without a change adds nothing.
function addChange(list, change) {
  if (change) list.push(change);
}

// The sha256 hex of a comparable text, or null for no text.
function hashOf(text) {
  return text === null ? null : createHash('sha256').update(text).digest('hex');
}

// The text before the last change, given the texts a file passed in order, the last one being its disk text: the last text
// that differs from the disk text. { hash } of that text (null for no text), or null when no change was passed.
function priorOf(passed) {
  const disk = passed.at(-1);
  for (let i = passed.length - 2; i >= 0; i -= 1) if (passed[i] !== disk) return { hash: hashOf(passed[i]) };
  return null;
}

// Adds the changes of one file of a record to the lists { earlier, certain, later }, and returns the texts the file passed,
// oldest first, ending with its disk text. Without a pair: base -> disk to `earlier`. With a pair: base -> before to
// `earlier`, before -> after to `certain`, after -> disk to `later`. `textless` leaves out the base step. When base is the
// after text, another hook recorded the write already, if the text before the last recorded change is the text before the
// write (`priorHash`, a hash of comparable text, undefined when unknown): then only base -> disk is left, uncertain.
function addFileChanges(name, pair, { base, disk, priorHash, textless }, { earlier, certain, later }) {
  if (pair === null) {
    if (textless) return [];
    addChange(earlier, fileChange(name, base, disk));
    return [base, disk];
  }
  const ownBefore = pair.before === null ? null : comparable(pair.before);
  const written = pair.after === null ? null : comparable(pair.after);
  if (base === written && base !== ownBefore && priorHash !== undefined && priorHash === hashOf(ownBefore)) {
    addChange(earlier, fileChange(name, base, disk));
    return [base, disk];
  }
  const ownAfter = differsOnlyInHeader(written, disk) ? disk : written;
  if (!textless) addChange(earlier, fileChange(name, base, ownBefore));
  addChange(certain, fileChange(name, ownBefore, ownAfter));
  addChange(later, fileChange(name, ownAfter, disk));
  return textless ? [ownBefore, ownAfter, disk] : [base, ownBefore, ownAfter, disk];
}

// The row of one list of changes of a record: one row names every file of the list, once each.
function rowOf(files, certain, { at, sessionId, event, undoes }) {
  const uncertainEvent = event === 'undo' || event === 'relocate' ? 'cli' : event;
  const row = { id: randomBytes(4).toString('hex'), at, session: sessionId, certain, event: certain ? event : uncertainEvent };
  if (certain && undoes !== undefined) row.undoes = undoes;
  row.files = files;
  return row;
}

// The YAML header of `text` as the lines between its opening and closing `---` lines, with the text under it. null when
// the text has no header.
function splitHeader(text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) return null;
  return { header: lines.slice(1, end), body: lines.slice(end + 1).join('\n') };
}

// True when the lines of `part` occur in `whole` in the same order, other lines allowed between them.
function inOrder(part, whole) {
  let from = 0;
  for (const line of part) {
    const at = whole.indexOf(line, from);
    if (at === -1) return false;
    from = at + 1;
  }
  return true;
}

// True when `disk` differs from `written` (both non-null) only in its YAML header, which Claude Code can add or change on a
// Write or Edit of a memory file. The text under the header is the same, and every header line of `written` is still in the
// header of `disk`, in the same order. A field another session added is then taken as part of the author's write, so it has
// no row of its own: the trade-off is that such a field is recorded as the author's change. A field that another session
// changed or removed fails this test and keeps its own uncertain row. The modified field is masked in both texts already.
function differsOnlyInHeader(written, disk) {
  if (written === null || disk === null || written === disk) return false;
  const have = splitHeader(disk);
  if (have === null) return false;
  const want = splitHeader(written);
  return (want === null ? written : want.body) === have.body && inOrder(want?.header ?? [], have.header);
}

// True for { before, after } where each side is a string or null.
function isWrittenPair(value) {
  return value !== null && typeof value === 'object'
    && (value.before === null || typeof value.before === 'string')
    && (value.after === null || typeof value.after === 'string');
}

/**
 * The text a Write or Edit leaves in its file, from its tool input and the text before it: the content of a Write, or
 * `before` with old_string replaced by new_string (every occurrence with replace_all). The replacement is taken as it is.
 * An Edit with an empty new_string also takes the line break after old_string, when `before` has one there: Claude Code
 * removes that line break too. undefined when that cannot be known: `before` is not a string, or old_string is empty or
 * not in it.
 */
export function textAfterWrite(toolName, toolInput, before) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Write') return typeof input.content === 'string' ? input.content : undefined;
  if (toolName !== 'Edit' || typeof before !== 'string') return undefined;
  const oldString = input.old_string;
  const newString = input.new_string;
  if (typeof oldString !== 'string' || oldString === '' || typeof newString !== 'string') return undefined;
  const takesBreak = newString === '' && !oldString.endsWith('\n') && before.includes(`${oldString}\n`);
  const target = takesBreak ? `${oldString}\n` : oldString;
  if (!before.includes(target)) return undefined;
  return input.replace_all === true ? before.split(target).join(newString) : before.replace(target, () => newString);
}

/**
 * Records the changes made to `memoryDir` since the last record. Called from the hooks: when nothing changed, or the memory
 * directory is gone but the index is still there, it writes no change and prunes changes.jsonl at most once a day; the
 * prune needs a day to have passed since the last one. Otherwise it takes the index lock and calls applyMemoryChanges.
 */
export function recordMemoryChanges(input) {
  const dir = historyDirOf(input.memoryDir);
  const now = input.now ?? Date.now();
  const scan = scanMemory(input.memoryDir);
  if (scan.status === 'error') return;
  const files = readIndex(dir);
  if (files && (scan.status === 'missing' || !differs(files, scan))) {
    if (pruneDue(dir, now)) pruneChanges(input.memoryDir, now);
    return;
  }
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  withStateFileLockSync(join(dir, 'index.json'), () => applyMemoryChanges(input), false, 5, 200, 500, 1000);
}

/**
 * The part of recordMemoryChanges that runs under the index lock. `own` maps a file name to the author's write: a pair
 * { before, after } of the file text right before and right after it (null for a file that did not exist), or just the
 * text before (string or null) when the text after is not known.
 *
 * Each changed file gives its changes to three lists: `earlier` (uncertain), `certain` and `later` (uncertain). Without a
 * pair, the file gives one uncertain change, base -> disk, to `earlier`, where base is the last known text of the file.
 * With a pair, three: base -> before to `earlier`, before -> after to `certain`, after -> disk to `later`. Each non-empty
 * list is one row, in that order, so a record gives at most three rows, and a file is named at most once in a row. The
 * text of a file after one row is the text before the next row of that file, because each file has at most one change
 * in each list. Two cases change the pair:
 * - base === after while base !== before, and the text before the last recorded change is `before` (priorHash in the index):
 *   another hook recorded the write already, so only base -> disk is left, uncertain. Without that proof the pair is recorded.
 * - the after text and the disk differ only in their YAML header (see differsOnlyInHeader): the disk is the after text.
 * A file too large to read keeps its last known text, so a later shrink is compared with that text. A tracked file with
 * no known text starts its chain at the author's before, with no first step, and gets no row without a pair.
 *
 * `event` is the event of the rows, `undoes` the id a certain row takes back. With no index yet, the current state becomes
 * the baseline and no row is written. A corrupt index or texts.json counts as missing, so the baseline is taken from the
 * disk; corrupt rows in changes.jsonl are kept.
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
  const earlier = [];
  const certain = [];
  const later = [];
  for (const name of names) {
    if (scan.present.has(name) && !scan.stats.has(name)) continue;
    const st = scan.stats.get(name) ?? null;
    const old = oldFiles?.get(name) ?? null;
    if (st && old && sameEntry(old, st)) {
      if (!st.tooLarge && !texts.has(name)) {
        const raw = readRaw(memoryDir, name);
        if (raw !== null) {
          texts.set(name, raw);
          // The text is new to the record, so the prior hash of the old one no longer describes it.
          files.set(name, entryOf(st));
        }
      }
      continue;
    }
    // A file too large to read keeps its last known text: it is the base when the file is back under the limit.
    if (st?.tooLarge) {
      files.set(name, entryOf(st, old?.priorHash));
      continue;
    }
    const raw = st ? readRaw(memoryDir, name) : null;
    if (st && raw === null) continue;
    const prev = oldTexts.get(name);
    const base = prev === undefined ? null : comparable(prev);
    const disk = raw === null ? null : comparable(raw);
    // A tracked file with no known text (texts.json lost or unreadable): only the author's write can start its chain.
    const textless = old !== null && prev === undefined;
    const passed = baseline
      ? []
      : addFileChanges(name, isWrittenPair(own[name]) ? own[name] : null, { base, disk, priorHash: old?.priorHash, textless }, { earlier, certain, later });
    // The prior hash after this record: the text before the last change recorded now. Without one, the old hash stays when
    // the text did not change, and is unknown when the text changed with no change recorded.
    const last = priorOf(passed);
    let priorHash = old?.priorHash;
    if (last) priorHash = last.hash;
    else if (base !== disk) priorHash = undefined;
    if (raw === null) {
      files.delete(name);
      texts.delete(name);
    } else {
      files.set(name, entryOf(st, priorHash));
      texts.set(name, raw);
    }
  }
  const meta = { at: new Date(now).toISOString(), sessionId, event, undoes };
  const rows = [
    [earlier, false],
    [certain, true],
    [later, false],
  ].filter(([list]) => list.length > 0).map(([list, isCertain]) => rowOf(list, isCertain, meta));
  // A row over MAX_FILE_BYTES is left out: it would push the rest of the history out.
  const stored = rows.filter((row) => Buffer.byteLength(JSON.stringify(row)) <= MAX_FILE_BYTES);
  const previous = stored.length > 0 ? readChangeLines(dir) : null;
  if (stored.length > 0) storeChanges(dir, stored);
  if (pruneDue(dir, now)) pruneUnderLock(dir, now);
  if (!baseline && rows.length === 0 && sameFiles(files, oldFiles) && sameTexts(texts, oldTexts)) return;
  try {
    saveState(dir, memoryDir, files, texts);
  } catch (error) {
    // The index still holds the state before this record, so the next record takes these changes again: their rows go back.
    if (previous !== null) writeChangeLines(dir, previous);
    throw error;
  }
}
