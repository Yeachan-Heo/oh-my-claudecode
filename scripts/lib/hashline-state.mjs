/**
 * The hashline state of the edit_file tool (OMC_HASHLINE=1): the tag line that a Read adds to its context, and the record of
 * the lines a Read showed. edit_file refuses an anchor on a line the model did not see (unseen_lines).
 *
 * A record lives in <cwd>/.omc/state/hashline/<session>/<key>.json, mode 0600, one per file. Without a record (a new process,
 * or no session id), only an anchor on a line longer than 2000 characters is refused: a Read cuts such lines.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { snapshotTag, splitLines } from './edit-apply.mjs';
import { readRegularFile, writeRegularFile } from './regular-file.mjs';

const TAG_LINE_MAX = 120;
const LONG_LINE = 2000;
const MAX_RANGES = 200;
const MAX_READ_BYTES = 4 * 1024 * 1024;

function realOf(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function recordPath(cwd, sessionId, filePath) {
  const session = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_');
  const key = createHash('sha256').update(realOf(filePath)).digest('hex').slice(0, 16);
  return join(cwd, '.omc', 'state', 'hashline', session, `${key}.json`);
}

function readRecord(cwd, sessionId, filePath) {
  if (!sessionId) return null;
  try {
    const record = JSON.parse(readRegularFile(recordPath(cwd, sessionId, filePath)));
    return Array.isArray(record?.ranges) ? record : null;
  } catch {
    return null;
  }
}

/** The line that opens a Read result: [PATH#TAG], at most 120 characters. The path is cut from the left when it is too long. */
export function hashlineTagLine(displayPath, text) {
  const tag = `#${snapshotTag(text)}]`;
  const room = TAG_LINE_MAX - 1 - tag.length;
  const path = displayPath.length > room ? displayPath.slice(displayPath.length - room) : displayPath;
  return `[${path}${tag}`;
}

/** Record the lines of a Read: from `offset` (1 when unset) for `limit` lines, or to the end of the file without a limit. */
export function recordHashlineView({ cwd, sessionId, filePath, offset, limit }) {
  if (!sessionId) return;
  const start = Number.isInteger(offset) && offset > 0 ? offset : 1;
  const end = Number.isInteger(limit) && limit > 0 ? start + limit - 1 : null;
  const record = readRecord(cwd, sessionId, filePath) ?? { path: realOf(filePath), ranges: [] };
  record.ranges = [...record.ranges, [start, end]].slice(-MAX_RANGES);
  const file = recordPath(cwd, sessionId, filePath);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeRegularFile(file, JSON.stringify(record), 0o600);
}

/** Forget the lines of a file after an edit: the line numbers have moved, so a new Read is needed. */
export function forgetHashlineView({ cwd, sessionId, filePath }) {
  if (!sessionId) return;
  try {
    unlinkSync(recordPath(cwd, sessionId, filePath));
  } catch {
    // No record to forget.
  }
}

/** The anchor lines (1-based) that were not shown by a Read. `lines` are the anchor lines; `text` is the file on disk. */
export function unseenLines({ cwd, sessionId, filePath, text, lines }) {
  const record = readRecord(cwd, sessionId, filePath);
  if (!record) {
    const all = splitLines(text).lines;
    return lines.filter((n) => (all[n - 1] ?? '').length > LONG_LINE);
  }
  return lines.filter((n) => !record.ranges.some(([start, end]) => n >= start && (end === null || n <= end)));
}

/**
 * The tag line for a Read that the hook sees, with the view recorded. '' when the file cannot be read as a regular file
 * of a size that fits, so a Read is never refused by the hook.
 */
export function hashlineForRead({ cwd, sessionId, displayPath, filePath, offset, limit }) {
  try {
    if (statSync(filePath).size > MAX_READ_BYTES) return '';
    const text = readRegularFile(filePath);
    recordHashlineView({ cwd, sessionId, filePath, offset, limit });
    return hashlineTagLine(displayPath, text);
  } catch {
    return '';
  }
}
