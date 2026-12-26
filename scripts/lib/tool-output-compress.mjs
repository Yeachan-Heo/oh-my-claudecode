/**
 * Compression of a tool result before it reaches the model. A log keeps its first and last lines and the error and summary
 * lines with their neighbours; a search result keeps 15 files and 5 hits per file; a diff keeps its headers, the commit
 * header block when the output starts with one, the changed lines with one line of context, and the error and summary
 * lines with their neighbours. Every kept line is a line of the input, apart from the omission markers and the collapsed
 * repeats `[×N]`. A result that saves less than 20% and less than 1 KiB is not returned. An input above 2 MiB is not
 * compressed.
 *
 * Ideas from the documentation only, no code copied: headroom (Apache-2.0: docs/content/docs/text-and-logs.mdx,
 * how-compression-works.mdx, wiki/LIMITATIONS.md) and rtk (Apache-2.0: README.md, the 20% threshold). Written in JavaScript
 * from that description; see NOTICE.
 *
 * The caller masks secrets before the text comes here and stores the original with storeOriginal.
 */

import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { compressJson, parseJsonDocument } from './tool-output-compress-json.mjs';
import { add, closeStore, openStore } from './fts-store.mjs';

export const COMPRESS_MIN_INPUT_BYTES = 4096;
export const COMPRESS_MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const COMPRESS_MIN_SAVED_BYTES = 1024;
export const COMPRESS_MIN_SAVED_RATIO = 0.2;
export const COMPRESS_BUDGET_MS = 2000;
/** The index of the originals (output_search, output_fetch) and its retention in days. */
export const OUTPUT_INDEX_NAME = 'output';
export const OUTPUT_RETENTION_DAYS = 7;
/**
 * Largest body of a cut, in characters, without its marker. Claude Code cuts a successful Bash result past about 30,000
 * characters (docs: tools-reference, Bash output limits), and the PostToolUse hook sees only successful calls. A body with its
 * marker under this size is not cut again by Claude Code, and the marker with the path of the original is never lost.
 */
export const INLINE_BODY_MAX_CHARS = 28000;
/** Largest original stored in full, in bytes. A larger text is not stored, so its result stays whole. */
export const ORIGINAL_MAX_BYTES = 4 * 1024 * 1024;

const NEVER_COMPRESSED = new Set(['Read', 'Edit', 'Write', 'NotebookEdit']);
const MARKER_PREFIX = '[omc-compressed: ';
const HEAD_LINES = 20;
const TAIL_LINES = 30;
const CONTEXT_LINES = 2;
const MAX_FILES = 15;
const MAX_HITS_PER_FILE = 5;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
const SPINNER_ONLY = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+\s*$/;
const ERROR_LINE = /error|fail|warn|panic|exception|Traceback/i;
const SUMMARY_LINE = /\bpassed\b|\bfailed\b|Tests:/;
/** An error or summary line. A command filter keeps it, with its text, in the result. */
export const isErrorOrSummary = (line) => ERROR_LINE.test(line) || SUMMARY_LINE.test(line);
// A hit is `path:line:` whose path has no space and looks like a path: a slash, an extension, or a bare name such as
// `Makefile`. A time stamp (`2026-12-22 10:23:45`, `Dec 22 10:23:45`, `[10:23:45]`, `12:34:56`) is not a path.
const HIT_LINE = /^([^\s:]+):\d+:/;
// A date prefix (`[22/Dec/2026:10:23:45]`, `2026/12/22`) has slashes but is a time stamp, so it is not a path.
const DATE_PREFIX = /^\[?(?:\d{1,4}[/-]\d{1,2}[/-]\d{1,4}|\d{1,2}\/[A-Za-z]{3}\/\d{4})$/;
const PATH_LIKE = /[\\/]|\.[A-Za-z][A-Za-z0-9]*$|^[A-Za-z_][\w.-]*$/;
const COMMIT_LINE = /^commit [0-9a-f]{7,40}\b/;
const DIFF_HEADER = /^(diff --git |index |--- |\+\+\+ |@@ )/;
const DIFF_CHANGE = /^[+-]/;
// A diff starts with `diff --git `, with a hunk `@@ -<n>`, or with a `--- ` line followed by `+++ `. A banner such as
// `--- build log ---` before a log does not start a diff. A `diff --git ` line among the first DIFF_BANNER_LINES non-empty
// lines does start one, so a banner printed before a diff does not hide its changes.
const DIFF_START = /^(diff --git |@@ -\d)/;
const DIFF_GIT_HEADER = /^diff --git /;
const DIFF_BANNER_LINES = 5;
const startsDiff = (lines, i) =>
  DIFF_START.test(lines[i]) || (lines[i].startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ '));

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Compresses one tool result. Returns `{ text, savedBytes, kind, sha }`, or null when the result is not compressed: a Read,
 * Edit, Write or NotebookEdit result, a text shorter than 4 KiB or longer than 2 MiB, a text that already carries the marker,
 * a text that saves too little, or a compression that runs past `limits.budgetMs` (2 s by default). `sha` is the sha256 of the
 * input text. `store` = `{ stateRoot, session, dryRun }` is needed by a JSON cut; a dry run names the original without
 * writing it.
 */
export function compressToolOutput({ toolName, text, limits = {}, store = null }) {
  if (NEVER_COMPRESSED.has(toolName) || typeof text !== 'string') return null;
  const budgetMs = limits.budgetMs ?? COMPRESS_BUDGET_MS;
  const minSavedBytes = limits.minSavedBytes ?? COMPRESS_MIN_SAVED_BYTES;
  const deadline = Date.now() + budgetMs;
  const inputBytes = Buffer.byteLength(text, 'utf8');
  if (inputBytes < COMPRESS_MIN_INPUT_BYTES || inputBytes > COMPRESS_MAX_INPUT_BYTES || isCompressedOutput(text)) return null;

  // A JSON document is never cut by lines: a line cut would leave text that is not JSON.
  const document = parseJsonDocument(text);
  if (document) {
    const json = compressJson({
      text,
      value: document.value,
      floor: { bytes: minSavedBytes, ratio: COMPRESS_MIN_SAVED_RATIO },
      original: store ? originalStorage(store) : null,
      deadline,
    });
    return json ? { text: json.text, savedBytes: json.savedBytes, kind: 'json', sha: sha256(text) } : null;
  }

  const lines = cleanLines(text.split('\n'));
  const kind = detectKind(lines);
  const cut = kind === 'diff' ? cutDiff(lines) : kind === 'search' ? cutSearch(lines) : cutLog(lines);
  const out = cut.join('\n');
  if (Date.now() >= deadline) return null;

  const savedBytes = inputBytes - Buffer.byteLength(out, 'utf8');
  if (savedBytes < minSavedBytes || savedBytes < inputBytes * COMPRESS_MIN_SAVED_RATIO) return null;
  return { text: out, savedBytes, kind, sha: sha256(text) };
}

// Where the original of a text goes, and how it is written. A dry run names the path and writes nothing.
function originalStorage({ stateRoot, session, dryRun = false }) {
  return {
    pathOf: (text) => originalPath(stateRoot, session, text),
    write: (text) => {
      if (!dryRun) storeOriginal(stateRoot, session, text);
    },
  };
}

const originalDir = (stateRoot, session) => join(stateRoot, 'state', 'compress', safeSegment(session));

// The directory of the originals ignores its own files, so `git add -A` in a project does not take them.
function writeGitignore(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(root, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

/** The path that storeOriginal gives a text, computed without writing it. */
export function originalPath(stateRoot, session, text) {
  return join(originalDir(stateRoot, session), `${sha256(text).slice(0, 12)}.txt`);
}

/**
 * Writes the original text to `<stateRoot>/state/compress/<session>/<sha12>.txt` atomically (a temporary file, then a rename)
 * and returns the path and the 12-character sha prefix. The session name is reduced to letters, digits, `_` and `-`.
 */
export function storeOriginal(stateRoot, session, text) {
  if (Buffer.byteLength(text, 'utf8') > ORIGINAL_MAX_BYTES) throw new Error('the original is over the stored size limit');
  const sha12 = sha256(text).slice(0, 12);
  const dir = originalDir(stateRoot, session);
  writeGitignore(join(stateRoot, 'state', 'compress'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${sha12}.txt`);
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // no temporary file was written
    }
    throw error;
  }
  return { path, sha12 };
}

/**
 * The marker that ends a compressed result, with the sizes and the path of the stored original. With `sha12` (the original is
 * in the output index) it also names the call that reads the original back.
 */
export function compressedMarker({ originalBytes, compressedBytes, kind, path, sha12 = null, removedLines = null }) {
  const hint = sha12 === null ? '' : `, output_fetch {sha: ${sha12}}`;
  const removed = removedLines === null ? '' : `, removed ${removedLines} lines`;
  return `${MARKER_PREFIX}${originalBytes}→${compressedBytes} B, kind=${kind}${removed}, original: ${path}${hint}]`;
}

/** True when the text already carries the marker, so it is never compressed a second time. */
export function isCompressedOutput(text) {
  return text.includes(MARKER_PREFIX);
}

/**
 * Indexes the original text of a compressed result in the `output` index, so output_fetch can read it by its sha12. Returns the
 * sha12, or null when the index is unavailable or the write fails: the result is compressed either way.
 */
export function indexOriginal(stateRoot, { session, agent, toolName, text }) {
  let store = null;
  try {
    store = openStore(OUTPUT_INDEX_NAME, { stateRoot, retentionDays: OUTPUT_RETENTION_DAYS });
    const added = add(store, {
      sourceKey: `${session}:${sha256(text)}`,
      kind: `tool:${toolName}`,
      session,
      agent,
      tool: toolName,
      text,
    });
    return added ? added.sha : null;
  } catch {
    return null;
  } finally {
    closeStore(store);
  }
}

export const safeSegment = (session) => String(session ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'session';

// Strips ANSI sequences, keeps the last state of a progress line (text after the last carriage return), drops spinner-only
// lines and collapses a run of identical lines into one line with its count.
function cleanLines(rawLines) {
  const cleaned = [];
  for (const raw of rawLines) {
    let line = raw.replace(ANSI, '');
    if (line.includes('\r')) line = line.split('\r').filter((part) => part.length > 0).pop() ?? '';
    if (!SPINNER_ONLY.test(line)) cleaned.push(line);
  }
  const collapsed = [];
  for (let i = 0; i < cleaned.length;) {
    let j = i + 1;
    while (j < cleaned.length && cleaned[j] === cleaned[i]) j++;
    const run = j - i;
    collapsed.push(run > 1 ? `${cleaned[i]} [×${run}]` : cleaned[i]);
    i = j;
  }
  return collapsed;
}

// A diff when the result starts with a diff or commit header, or when most of its lines are diff lines. A diff line in the
// middle of a log does not make the whole result a diff.
function detectKind(lines) {
  const nonEmpty = lines.filter((line) => line !== '');
  if (nonEmpty.length === 0) return 'log';
  const first = nonEmpty[0];
  const diffLines = nonEmpty.filter((line) => DIFF_HEADER.test(line) || DIFF_CHANGE.test(line)).length;
  const banner = nonEmpty.slice(0, DIFF_BANNER_LINES).some((line) => DIFF_GIT_HEADER.test(line));
  if (banner || startsDiff(lines, lines.indexOf(first)) || COMMIT_LINE.test(first) || diffLines * 2 > nonEmpty.length) return 'diff';
  const hits = nonEmpty.filter((line) => hitPath(line) !== null).length;
  return hits * 5 >= nonEmpty.length * 4 ? 'search' : 'log';
}

// The path of a hit line, or null when the line is not a `path:line:` hit or its prefix is a date.
function hitPath(line) {
  const match = HIT_LINE.exec(line);
  if (!match || !PATH_LIKE.test(match[1]) || DATE_PREFIX.test(match[1])) return null;
  return match[1];
}

function cutLog(lines) {
  const keep = lines.map((_, i) => i < HEAD_LINES || i >= lines.length - TAIL_LINES);
  lines.forEach((line, i) => {
    if (!ERROR_LINE.test(line) && !SUMMARY_LINE.test(line)) return;
    for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(lines.length - 1, i + CONTEXT_LINES); j++) keep[j] = true;
  });
  return withOmissions(lines, keep);
}

// Search results: the first 15 files in input order, 5 hits each. An error or summary line that is not a hit is kept; any
// other line that is not a hit is left out and counted in the marker.
function cutSearch(lines) {
  const kept = [];
  const hitsByFile = new Map();
  const omittedFiles = new Set();
  let omitted = 0;
  let otherOmitted = 0;
  for (const line of lines) {
    const file = hitPath(line);
    if (file === null) {
      if (ERROR_LINE.test(line) || SUMMARY_LINE.test(line)) kept.push(line);
      else if (line !== '') otherOmitted++;
      continue;
    }
    if (!hitsByFile.has(file)) {
      if (hitsByFile.size >= MAX_FILES) {
        omittedFiles.add(file);
        omitted++;
        continue;
      }
      hitsByFile.set(file, 0);
    }
    const count = hitsByFile.get(file);
    if (count >= MAX_HITS_PER_FILE) {
      omittedFiles.add(file);
      omitted++;
      continue;
    }
    hitsByFile.set(file, count + 1);
    kept.push(line);
  }
  if (omitted > 0) kept.push(`[+${omitted} more matches in ${omittedFiles.size} files]`);
  if (otherOmitted > 0) kept.push(`[... ${otherOmitted} lines omitted]`);
  return kept;
}

// Keeps the diff headers and changes with one line of context, every commit header block whole (from a `commit` line to
// the next diff header), and the error and summary lines with CONTEXT_LINES of context, so a failure that a command prints
// after a diff is not dropped.
function cutDiff(lines) {
  const keep = lines.map((line) => DIFF_HEADER.test(line) || DIFF_CHANGE.test(line));
  let inHeader = false;
  lines.forEach((line, i) => {
    if (COMMIT_LINE.test(line)) inHeader = true;
    else if (DIFF_HEADER.test(line)) inHeader = false;
    if (inHeader) keep[i] = true;
  });
  lines.forEach((line, i) => {
    const change = DIFF_CHANGE.test(line);
    if (!change && !ERROR_LINE.test(line) && !SUMMARY_LINE.test(line)) return;
    const reach = change ? 1 : CONTEXT_LINES;
    for (let j = Math.max(0, i - reach); j <= Math.min(lines.length - 1, i + reach); j++) keep[j] = true;
  });
  return withOmissions(lines, keep);
}

// Replaces each run of dropped lines with one marker line that counts them.
function withOmissions(lines, keep) {
  const out = [];
  let omitted = 0;
  lines.forEach((line, i) => {
    if (!keep[i]) {
      omitted++;
      return;
    }
    if (omitted > 0) {
      out.push(`[... ${omitted} lines omitted]`);
      omitted = 0;
    }
    out.push(line);
  });
  if (omitted > 0) out.push(`[... ${omitted} lines omitted]`);
  return out;
}
