/**
 * Delta delivery of the fixed text of a Stop block (OMC_CONTEXT_DELTA=1). The full text goes out first, after a change of its text,
 * after a new epoch (SessionStart compact or clear), and when no baseline has been approved. Otherwise the block carries a reminder with the hash prefix and the path of the full text. A delivery becomes the
 * baseline at the next event of the session, so an interrupted turn does not move it. Variable fields are not passed here: the
 * caller appends them in full.
 */

/* global process */
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveSessionStatePathsForHook } from './state-root.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Session-scoped state goes through the canonical session path resolver: state/sessions/<session>/context-delivery-state.json,
// with the stored full texts and the measurement file beside it.
async function sessionPathsOf(stateRoot, session) {
  const { writePath } = await resolveSessionStatePathsForHook(stateRoot, 'context-delivery', session, { omcRoot: stateRoot });
  const dir = dirname(writePath);
  return { dir, stateFile: writePath, measurements: join(dir, 'context-delivery.jsonl') };
}

function readState(stateFile) {
  try {
    const stored = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      epoch: Number.isInteger(stored.epoch) ? stored.epoch : 0,
      baseline: stored.baseline ?? {},
      pending: stored.pending ?? {},
    };
  } catch {
    return { epoch: 0, baseline: {}, pending: {} };
  }
}

// Atomic write (a temporary file, then a rename), owner-only.
function writeAtomic(path, text) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, path);
}

const writeState = (stateFile, state) => writeAtomic(stateFile, JSON.stringify(state));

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
export async function deliverContext({ stateRoot, session, key, fixed }) {
  const paths = await sessionPathsOf(stateRoot, session);
  const state = readState(paths.stateFile);
  const hash = sha256(fixed);
  const fullPath = join(paths.dir, `${hash}.txt`);
  const baseline = state.baseline[key];
  let text;
  if (baseline && baseline.sha256 === hash && baseline.epoch === state.epoch && storedIntact(fullPath, hash)) {
    text = `[${key} unchanged since the last turn, sha ${hash.slice(0, 8)}; full text: ${fullPath}]`;
  } else {
    writeAtomic(fullPath, fixed);
    text = fixed;
  }

  state.pending[key] = { sha256: hash, epoch: state.epoch };
  writeState(paths.stateFile, state);

  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const row = { epoch: state.epoch, key, bytes: Buffer.byteLength(fixed, 'utf8'), sha256: hash };
  appendFileSync(paths.measurements, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  return text;
}

/** Makes the pending deliveries of the session the baseline. Called at the next event of the session other than SessionStart. */
export async function approveContextBaselines({ stateRoot, session }) {
  const paths = await sessionPathsOf(stateRoot, session);
  const state = readState(paths.stateFile);
  if (Object.keys(state.pending).length === 0) return;
  state.baseline = { ...state.baseline, ...state.pending };
  state.pending = {};
  writeState(paths.stateFile, state);
}

/** Raises the epoch at SessionStart compact or clear: the next delivery of every block is in full. Other sources change nothing. */
export async function bumpContextEpoch({ stateRoot, session, source }) {
  if (source !== 'compact' && source !== 'clear') return;
  const paths = await sessionPathsOf(stateRoot, session);
  const state = readState(paths.stateFile);
  state.epoch += 1;
  writeState(paths.stateFile, state);
}
