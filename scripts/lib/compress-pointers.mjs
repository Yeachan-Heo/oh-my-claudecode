/**
 * The pointer block that SessionStart adds after a compaction (OMC_COMPRESS_POINTERS=1). It names the newest outputs of the
 * session that the output index keeps, each with the output_fetch call that reads it back. At most POINTER_MAX_ENTRIES
 * entries and POINTER_BLOCK_MAX_BYTES bytes; the oldest entries are dropped first. Returns null when the index does not exist
 * or the session has no outputs in it. Reading never creates the index.
 */

import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { closeStore, listSources, openStore } from './fts-store.mjs';
import { OUTPUT_INDEX_NAME, OUTPUT_RETENTION_DAYS } from './tool-output-compress.mjs';

export const POINTER_MAX_ENTRIES = 8;
export const POINTER_BLOCK_MAX_BYTES = 800;

const HEADER = '[OMC: outputs saved before the compaction; read one back with output_fetch]';
const TOOL_CHARS = 60;

/** The block for `session` under `stateRoot` (the .omc root), or null when there is nothing to point to. */
export function compressPointerBlock(stateRoot, session) {
  if (!existsSync(join(stateRoot, 'state', 'fts', `${OUTPUT_INDEX_NAME}.db`))) return null;
  let store = null;
  try {
    store = openStore(OUTPUT_INDEX_NAME, { stateRoot, retentionDays: OUTPUT_RETENTION_DAYS });
    const rows = listSources(store, { session, limit: POINTER_MAX_ENTRIES });
    let block = HEADER;
    let entries = 0;
    for (const row of rows) {
      const tool = String(row.tool ?? row.kind).replace(/[^A-Za-z0-9_.:@-]/g, '_').slice(0, TOOL_CHARS);
      const next = `${block}\n- ${tool}, ${row.bytes} B, output_fetch {sha: ${row.sha}}`;
      if (Buffer.byteLength(next, 'utf8') > POINTER_BLOCK_MAX_BYTES) break;
      block = next;
      entries += 1;
    }
    return entries === 0 ? null : block;
  } finally {
    closeStore(store);
  }
}
