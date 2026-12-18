/* global Buffer */
/**
 * Startup pointer to a session imported with `omc session import --next-session`. The marker is
 * `<imports>/pending.json` = {"schemaVersion": 1, "document": "<name>.md"}; the document stays in the imports
 * directory and is never copied into the SessionStart context. The pointer names its path and says to read it in ranges.
 */
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';

export const PENDING_IMPORT_FILE = 'pending.json';

const POINTER_MAX_BYTES = 300;
const DOCUMENT_NAME = /^[A-Za-z0-9._-]+\.md$/;

/** The pointer text for a document path, or null when it would not fit in 300 bytes. */
export function importPointer(documentPath) {
  const text = `[OMC] Imported session ready: read ${documentPath} in ranges with the Read tool before continuing.`;
  return Buffer.byteLength(text, 'utf8') <= POINTER_MAX_BYTES ? text : null;
}

/**
 * The queued import of `importsDir`, if its marker names a document that still exists. A marker that names no valid
 * document is removed: it could never be shown.
 */
export function readPendingImport(importsDir) {
  const pendingPath = join(importsDir, PENDING_IMPORT_FILE);
  if (!existsSync(pendingPath)) return null;
  let document = '';
  try {
    const marker = JSON.parse(readFileSync(pendingPath, 'utf8'));
    if (marker && typeof marker.document === 'string') document = marker.document;
  } catch {
    document = '';
  }
  const documentPath = join(importsDir, document);
  if (!DOCUMENT_NAME.test(document) || !existsSync(documentPath)) {
    clearPendingImport(pendingPath);
    return null;
  }
  return { pendingPath, documentPath };
}

/** Remove the marker. Best effort: a marker that cannot be removed is shown again at the next start. */
export function clearPendingImport(pendingPath) {
  try {
    unlinkSync(pendingPath);
  } catch {
    // Left for the next start.
  }
}
