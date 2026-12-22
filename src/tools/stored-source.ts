/**
 * Stored source: the `source` argument of sandbox_run (OMC_STORED_SOURCE=1) names a saved result instead of carrying its text.
 * The kinds are `sha:<sha12>` (the output index: sandbox runs and compressed tool results), `doc:<label>` (store_add) and
 * `agent:<id>` (the saved report of a subagent, OMC_AGENT_RESULT=1). Each is read from the project of the caller only. The text
 * goes to a file that only its owner reads; the program is given the path in OMC_SOURCE, and the file and its directory are
 * removed after the run. Only the output of the program comes back to the model.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeStore,
  fetch,
  ftsStoreUnavailableReason,
  kindBytes,
  kindTexts,
  openStore,
  type FtsStore,
} from '../../scripts/lib/fts-store.mjs';
import { OUTPUT_INDEX_NAME, OUTPUT_RETENTION_DAYS } from '../../scripts/lib/tool-output-compress.mjs';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { readStoredAgentReport } from './agent-result-tools.js';
import { LABEL_PATTERN } from './sandbox/store-add.js';

/** The longest source in bytes, unless OMC_STORED_SOURCE_MAX_BYTES names another limit: 64 MiB. */
const DEFAULT_MAX_BYTES = 67_108_864;
const SHA_PATTERN = /^[0-9a-f]{12}$/;

export interface StoredSource {
  /** The source as the caller named it, e.g. `sha:<sha12>`. */
  label: string;
  bytes: number;
  text: string;
}

export interface StoredSourceError {
  error: string;
}

type Resolved = StoredSource | StoredSourceError;

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

/** True when a sandbox_run may take a `source` argument: the switch OMC_STORED_SOURCE=1 is set. */
export function storedSourceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_STORED_SOURCE === '1';
}

/** The longest source in bytes: OMC_STORED_SOURCE_MAX_BYTES when it is a positive integer, else 64 MiB. */
export function storedSourceMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.OMC_STORED_SOURCE_MAX_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_BYTES;
}

const tooLarge = (spec: string, maxBytes: number): StoredSourceError => ({ error: `${spec}: source too large (limit ${maxBytes}).` });

// Runs `action` on the output index of the project; an index that is off, or a failure, answers with the reason.
function withOutputIndex(projectRoot: string, action: (store: FtsStore) => Resolved): Resolved {
  const unavailable = ftsStoreUnavailableReason();
  if (unavailable !== null) return { error: unavailable };
  let store: FtsStore | null = null;
  try {
    store = openStore(OUTPUT_INDEX_NAME, { stateRoot: getOmcRoot(projectRoot), retentionDays: OUTPUT_RETENTION_DAYS });
    if (!store) return { error: 'the output index is unavailable' };
    return action(store);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    closeStore(store);
  }
}

function fromOutputIndex(spec: string, sha: string, projectRoot: string, maxBytes: number): Resolved {
  if (!SHA_PATTERN.test(sha)) return { error: `${spec}: sha must be the 12-character lowercase hex sha of a saved output.` };
  return withOutputIndex(projectRoot, (store) => {
    // One character past the limit tells a source that is too long apart from one that fits.
    const found = fetch(store, sha, { limit: maxBytes + 1 });
    if (!found) return { error: `${spec}: not found in the output index.` };
    if (found.next_offset !== null || bytes(found.text) > maxBytes) return tooLarge(spec, maxBytes);
    return { label: spec, bytes: bytes(found.text), text: found.text };
  });
}

function fromDocuments(spec: string, label: string, projectRoot: string, maxBytes: number): Resolved {
  if (!LABEL_PATTERN.test(label)) return { error: `${spec}: the label is the one store_add took (letters, digits, "_", "." or "-").` };
  return withOutputIndex(projectRoot, (store) => {
    const kind = `doc:${label}`;
    const total = kindBytes(store, kind);
    if (total === null) return { error: 'the output index is unavailable' };
    if (total > maxBytes) return tooLarge(spec, maxBytes);
    // The newest version of each document, each without its [path] line; several documents follow one another, one newline apart.
    const texts = kindTexts(store, kind);
    if (texts === null) return { error: 'the output index is unavailable' };
    if (texts.length === 0) return { error: `${spec}: no document has this label.` };
    const text = texts.join('\n');
    if (bytes(text) > maxBytes) return tooLarge(spec, maxBytes);
    return { label: spec, bytes: bytes(text), text };
  });
}

function fromAgent(spec: string, agentId: string, projectRoot: string, maxBytes: number): Resolved {
  if (process.env.OMC_AGENT_RESULT !== '1') return { error: `${spec}: agent: requires OMC_AGENT_RESULT=1 (it keeps the subagent reports).` };
  const report = readStoredAgentReport(agentId, projectRoot);
  if ('error' in report) return { error: `${spec}: ${report.error}` };
  if (report.truncated) return { error: `${spec}: the saved report was cut when it was saved, so it is not read as whole.` };
  if (bytes(report.text) > maxBytes) return tooLarge(spec, maxBytes);
  return { label: spec, bytes: bytes(report.text), text: report.text };
}

/**
 * Resolves a source spec (`sha:<sha12>`, `doc:<label>` or `agent:<id>`) in the project of `projectRoot`. Returns the text and its
 * byte count, or the reason it cannot be read: an unknown kind, a malformed or unknown id, a store that is off, or a source over
 * the limit OMC_STORED_SOURCE_MAX_BYTES.
 */
export function resolveStoredSource(spec: string, projectRoot: string): Resolved {
  const colon = spec.indexOf(':');
  const kind = colon < 0 ? '' : spec.slice(0, colon);
  const key = colon < 0 ? '' : spec.slice(colon + 1);
  const maxBytes = storedSourceMaxBytes();
  if (kind === 'sha') return fromOutputIndex(spec, key, projectRoot, maxBytes);
  if (kind === 'doc') return fromDocuments(spec, key, projectRoot, maxBytes);
  if (kind === 'agent') return fromAgent(spec, key, projectRoot, maxBytes);
  return { error: `unknown source kind in "${spec}": use sha:<sha>, doc:<label> or agent:<id>.` };
}

/**
 * Writes `text` to a new file that only its owner can read, runs `action` with the file's path, and removes the file and its
 * directory after it, also when the action throws.
 */
export async function withSourceFile<T>(text: string, action: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'omc-source-'));
  try {
    const file = join(dir, 'source.txt');
    writeFileSync(file, text, { encoding: 'utf8', mode: 0o400 });
    return await action(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
