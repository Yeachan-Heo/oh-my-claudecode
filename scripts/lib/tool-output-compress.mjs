/**
 * Compression of a tool result before it reaches the model: the cut (tool-output-cut.mjs) and the store of the original.
 * The caller masks secrets before the text comes here and stores the original with storeOriginal.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { add, closeStore, openStore } from './fts-store.mjs';
import { compressJson, parseJsonDocument } from './tool-output-compress-json.mjs';
import { cutToolOutput } from './tool-output-cut.mjs';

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

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Compresses one tool result. Returns `{ text, savedBytes, kind, sha }`, or null when the result is not compressed (see
 * cutToolOutput). `store` = `{ stateRoot, session, dryRun }` is needed by a JSON table or cut: it stores its original under the
 * state root, and a dry run names the original without writing it. `sha` is the sha256 of the input text.
 */
export function compressToolOutput({ toolName, text, limits = {}, store = null }) {
  const cut = cutToolOutput({
    toolName,
    text,
    minSavedBytes: limits.minSavedBytes,
    budgetMs: limits.budgetMs,
    original: store ? originalStorage(store) : null,
    json: { compressJson, parseJsonDocument },
  });
  return cut && { ...cut, sha: sha256(text) };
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

/** The directory of one session's compression files: the stored originals and the pressure count. */
export function compressSessionDir(stateRoot, session) {
  return join(stateRoot, 'state', 'compress', safeSegment(session));
}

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
  return join(compressSessionDir(stateRoot, session), `${sha256(text).slice(0, 12)}.txt`);
}

/**
 * Writes the original text to `<stateRoot>/state/compress/<session>/<sha12>.txt` atomically (a temporary file, then a rename)
 * and returns the path and the 12-character sha prefix. The session name is reduced to letters, digits, `_` and `-`.
 */
export function storeOriginal(stateRoot, session, text) {
  if (Buffer.byteLength(text, 'utf8') > ORIGINAL_MAX_BYTES) throw new Error('the original is over the stored size limit');
  const sha12 = sha256(text).slice(0, 12);
  const dir = compressSessionDir(stateRoot, session);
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
