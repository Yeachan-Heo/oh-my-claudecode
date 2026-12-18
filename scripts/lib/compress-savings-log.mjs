/**
 * Savings log of the tool-result compression (OMC_COMPRESS_OUTPUT, scripts/post-tool-verifier.mjs): one JSON line per
 * compressed call with `{ts, session, agent, tool, kind, rule, before, after, shadow}`, sizes in bytes. The text of a
 * result is never written. Rows older than 30 days are dropped when the log is written.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { withStateFileLockAtPathSync } from './atomic-write.mjs';
import { readRegularFile, writeRegularFile } from './regular-file.mjs';

export const SAVINGS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The path of the savings log under an OMC state root. */
export function savingsLogPath(stateRoot) {
  return join(stateRoot, 'state', 'compress', 'savings.jsonl');
}

// A line is kept when its `ts` is within the retention. A line that does not parse is dropped with the old ones.
function isRecent(line, cutoff) {
  try {
    return Date.parse(JSON.parse(line).ts) >= cutoff;
  } catch {
    return false;
  }
}

/**
 * Appends rows to the savings log under a lock, and rewrites it without the rows older than the retention. Each row is
 * already a complete object with its `ts`. A write error throws; the caller treats it as advisory.
 */
export function appendSavingsRows(file, rows, now = Date.now()) {
  if (rows.length === 0) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const cutoff = now - SAVINGS_RETENTION_MS;
  const fresh = rows.map((row) => JSON.stringify(row));
  withStateFileLockAtPathSync(`${file}.lock`, () => {
    const kept = existsSync(file)
      ? readRegularFile(file).split('\n').filter((line) => line !== '' && isRecent(line, cutoff))
      : [];
    writeRegularFile(file, [...kept, ...fresh].join('\n') + '\n', 0o600);
  }, true);
}
