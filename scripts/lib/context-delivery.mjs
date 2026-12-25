/**
 * Delta delivery of the fixed text of a Stop block (OMC_CONTEXT_DELTA=1). The full text goes out first, after a change of its text,
 * after a new epoch (SessionStart compact or clear, or a newer compaction record of the session), and when no baseline has been
 * approved. Otherwise the block carries a reminder with the hash prefix and the path of the full text. A delivery becomes the
 * baseline at the next event of the session, so an interrupted turn does not move it. Variable fields are not passed here: the
 * caller appends them in full.
 */

/* global process */
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The Jev log directory, where the compaction spool lives (OMC_JEV_LOG_DIR, else ~/.omc/state/jev).
const stateDirOf = (env = process.env) => env.OMC_JEV_LOG_DIR || join(homedir(), '.omc', 'state', 'jev');

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const safeSegment = (session) => String(session ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'session';
const dirOf = (stateRoot) => join(stateRoot, 'state', 'context-delivery');
const sessionDirOf = (stateRoot, session) => join(dirOf(stateRoot), safeSegment(session));
const stateFileOf = (stateRoot, session) => join(sessionDirOf(stateRoot, session), 'state.json');

function readState(stateRoot, session) {
  try {
    const stored = JSON.parse(readFileSync(stateFileOf(stateRoot, session), 'utf8'));
    return {
      epoch: Number.isInteger(stored.epoch) ? stored.epoch : 0,
      approvedAt: Number.isFinite(stored.approvedAt) ? stored.approvedAt : 0,
      spoolSeenMs: Number.isFinite(stored.spoolSeenMs) ? stored.spoolSeenMs : 0,
      baseline: stored.baseline ?? {},
      pending: stored.pending ?? {},
    };
  } catch {
    return { epoch: 0, approvedAt: 0, spoolSeenMs: 0, baseline: {}, pending: {} };
  }
}

// Atomic write (a temporary file, then a rename), owner-only.
function writeAtomic(path, text) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, path);
}

const writeState = (stateRoot, session, state) => writeAtomic(stateFileOf(stateRoot, session), JSON.stringify(state));

// The newest compaction record of the session in the spool that is newer than `since` (milliseconds), or 0.
function newestCompactionRecord(session, since) {
  // The spool the compaction module writes to: <state dir>/compaction-spool, where the state dir is that of the Jev log.
  const spool = join(stateDirOf(), 'compaction-spool');
  let names;
  try {
    names = readdirSync(spool);
  } catch {
    return 0;
  }
  let newest = 0;
  for (const name of names) {
    if (!name.startsWith(`${session}--`)) continue;
    try {
      const modified = statSync(join(spool, name)).mtimeMs;
      if (modified > since && modified > newest) newest = modified;
    } catch {
      // a record that vanished while listing is not counted
    }
  }
  return newest;
}

// The full text is intact when its file holds exactly the text the hash names.
function storedIntact(file, hash) {
  try {
    return sha256(readFileSync(file, 'utf8')) === hash;
  } catch {
    return false;
  }
}

/**
 * Returns the text that the block carries for `fixed` under `key`: the full text, or a reminder of 135 to 220 bytes with the first
 * eight hash characters and the path of the full text. Writes one measurement row for the delivery.
 */
export function deliverContext({ stateRoot, session, key, fixed }) {
  const state = readState(stateRoot, session);
  const newest = newestCompactionRecord(session, Math.max(state.approvedAt, state.spoolSeenMs));
  if (newest > 0) {
    state.epoch += 1;
    state.spoolSeenMs = newest;
  }

  const hash = sha256(fixed);
  const fullPath = join(sessionDirOf(stateRoot, session), `${hash}.txt`);
  const baseline = state.baseline[key];
  let text;
  if (baseline && baseline.sha256 === hash && baseline.epoch === state.epoch && storedIntact(fullPath, hash)) {
    text = `[${key} unchanged since the last turn, sha ${hash.slice(0, 8)}; full text: ${fullPath}]`;
  } else {
    writeAtomic(fullPath, fixed);
    text = fixed;
  }

  state.pending[key] = { sha256: hash, epoch: state.epoch };
  writeState(stateRoot, session, state);

  mkdirSync(dirOf(stateRoot), { recursive: true, mode: 0o700 });
  const row = { epoch: state.epoch, key, bytes: Buffer.byteLength(fixed, 'utf8'), sha256: hash };
  appendFileSync(join(dirOf(stateRoot), `${safeSegment(session)}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  return text;
}

/** Makes the pending deliveries of the session the baseline. Called at the next event of the session other than SessionStart. */
export function approveContextBaselines({ stateRoot, session }) {
  const state = readState(stateRoot, session);
  if (Object.keys(state.pending).length === 0) return;
  state.baseline = { ...state.baseline, ...state.pending };
  state.pending = {};
  state.approvedAt = Date.now();
  writeState(stateRoot, session, state);
}

/** Raises the epoch at SessionStart compact or clear: the next delivery of every block is in full. Other sources change nothing. */
export function bumpContextEpoch({ stateRoot, session, source }) {
  if (source !== 'compact' && source !== 'clear') return;
  const state = readState(stateRoot, session);
  state.epoch += 1;
  writeState(stateRoot, session, state);
}
