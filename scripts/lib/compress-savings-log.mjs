/**
 * Savings log of the tool-result compression (OMC_COMPRESS_OUTPUT, scripts/post-tool-verifier.mjs): one JSON line per
 * compressed call with `{ts, session, agent, tool, kind, rule, before, after, shadow}`, sizes in bytes. The text of a
 * result is never written. A row is appended without a lock. Once a day the log is pruned: rows older than 30 days are
 * dropped, and so are the stored originals of sessions whose directory has not been written for 30 days. A row written
 * during a prune can be lost; the log is advisory.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { withStateFileLockAtPathSync } from './atomic-write.mjs';
import { appendRegularFile, readRegularFile, writeRegularFile } from './regular-file.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
export const SAVINGS_RETENTION_MS = 30 * DAY_MS;
const PRUNE_INTERVAL_MS = DAY_MS;
const PRUNE_LOCK_TIMEOUT_MS = 500;

/** The path of the savings log under an OMC state root. */
export function savingsLogPath(stateRoot) {
  return join(stateRoot, 'state', 'compress', 'savings.jsonl');
}

/**
 * The rows of the savings log written at or after `sinceMs` (epoch milliseconds), in file order. A missing log has no rows. A line
 * that does not parse, or a row without a time or with non-numeric sizes, is skipped.
 */
export function readSavingsRows(file, sinceMs) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readRegularFile(file).split('\n')) {
    if (line === '') continue;
    const row = parseSavingsRow(line);
    if (row && Date.parse(row.ts) >= sinceMs) rows.push(row);
  }
  return rows;
}

function parseSavingsRow(line) {
  try {
    const row = JSON.parse(line);
    return Number.isFinite(Date.parse(row.ts)) && Number.isFinite(row.before) && Number.isFinite(row.after) ? row : null;
  } catch {
    return null;
  }
}

// A line is kept when its `ts` is within the retention. A line that does not parse is dropped with the old ones.
function isRecent(line, cutoff) {
  try {
    return Date.parse(JSON.parse(line).ts) >= cutoff;
  } catch {
    return false;
  }
}

// The prune stamp is an empty file whose mtime is the last prune.
const pruneStampPath = (file) => `${file}.pruned`;

function pruneDue(file, now) {
  const stamp = pruneStampPath(file);
  return !existsSync(stamp) || statSync(stamp).mtimeMs < now - PRUNE_INTERVAL_MS;
}

// Removes the stored originals of the sessions whose directory has not been written since the cutoff.
function pruneOriginals(dir, cutoff) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
  }
}

// Rewrites the log without the old rows. A lock that is not free within the short timeout skips this prune.
function pruneSavings(file, now) {
  const cutoff = now - SAVINGS_RETENTION_MS;
  withStateFileLockAtPathSync(`${file}.lock`, () => {
    const kept = existsSync(file) ? readRegularFile(file).split('\n').filter((line) => line !== '' && isRecent(line, cutoff)) : [];
    writeRegularFile(file, kept.map((line) => `${line}\n`).join(''), 0o600);
    writeRegularFile(pruneStampPath(file), '', 0o600);
    pruneOriginals(dirname(file), cutoff);
  }, true, 50, 2000, 3000, PRUNE_LOCK_TIMEOUT_MS);
}

// Prunes the stored originals under `dir` (the request compression keeps them in the home directory) once a day, also in a run that writes
// no saving row: a session that stopped writing goes after the retention. A missing directory has nothing to prune; the stamp is written after
// the prune, so a failed prune is retried in the next run.
export function pruneHomeOriginals(dir, now = Date.now()) {
  if (!existsSync(dir) || !pruneDue(dir, now)) return;
  withStateFileLockAtPathSync(`${dir}.lock`, () => {
    if (!pruneDue(dir, now)) return;
    pruneOriginals(dir, now - SAVINGS_RETENTION_MS);
    writeRegularFile(pruneStampPath(dir), '', 0o600);
  }, true, 50, 2000, 3000, PRUNE_LOCK_TIMEOUT_MS);
}

/**
 * Appends rows to the savings log, then prunes it when the last prune is a day old or more (or never happened). Each row is
 * already a complete object with its `ts`. A write error throws; the caller treats it as advisory.
 */
export function appendSavingsRows(file, rows, now = Date.now()) {
  if (rows.length === 0) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendRegularFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''), 0o600);
  if (pruneDue(file, now)) pruneSavings(file, now);
}
