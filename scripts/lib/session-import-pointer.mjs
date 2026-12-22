/* global Buffer */
/**
 * Startup pointer to a session imported with `omc session import --next-session`. The marker is
 * `<imports>/pending.json` = {"schemaVersion": 1, "document": "<name>.md", "documentSha256": "<hex>", "queuedAt": "<ISO>"}.
 * The document stays in the imports directory and is never copied into the SessionStart context. The pointer names its
 * path and says to read it in ranges.
 *
 * The hook shows the pointer only for a marker queued within the last 24 hours whose document is a regular file (not a
 * symlink) with the recorded sha256. Any other marker is removed, because it could not be shown safely.
 */
import { createHash } from 'crypto';
import { lstatSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';

export const PENDING_IMPORT_FILE = 'pending.json';

const POINTER_MAX_BYTES = 300;
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DOCUMENT_NAME = /^[A-Za-z0-9._-]+\.md$/;

/** The pointer text for a document path, or null when it would not fit in 300 bytes. */
export function importPointer(documentPath) {
  const text = `[OMC] Imported session ready: read ${documentPath} in ranges with the Read tool before continuing.`;
  return Buffer.byteLength(text, 'utf8') <= POINTER_MAX_BYTES ? text : null;
}

/** The sha256 hex digest of a document's bytes, as the marker records it. */
export function documentSha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The document path a marker names, or null when the marker is not a fresh, intact queue entry. */
function queuedDocumentPath(importsDir, raw, nowMs) {
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!marker || typeof marker !== 'object') return null;
  if (marker.schemaVersion !== 1 || typeof marker.document !== 'string' || !DOCUMENT_NAME.test(marker.document)) return null;
  const queuedMs = Date.parse(marker.queuedAt);
  if (!Number.isFinite(queuedMs) || nowMs - queuedMs > PENDING_MAX_AGE_MS) return null;
  const documentPath = join(importsDir, marker.document);
  try {
    // lstat, not stat: a symlink named like the document is not the imported file.
    if (!lstatSync(documentPath).isFile()) return null;
    if (documentSha256(readFileSync(documentPath)) !== marker.documentSha256) return null;
  } catch {
    return null;
  }
  return documentPath;
}

/**
 * The queued import of `importsDir`, when its marker is valid (see the file comment). An invalid marker is removed:
 * it could never be shown.
 */
export function readPendingImport(importsDir, nowMs = Date.now()) {
  const pendingPath = join(importsDir, PENDING_IMPORT_FILE);
  let raw;
  try {
    raw = readFileSync(pendingPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    clearPendingImport(pendingPath);
    return null;
  }
  const markerSha256 = documentSha256(raw);
  const documentPath = queuedDocumentPath(importsDir, raw, nowMs);
  if (documentPath === null) {
    clearPendingImport(pendingPath, markerSha256);
    return null;
  }
  return { pendingPath, documentPath, markerSha256 };
}

/**
 * Remove the marker, best effort. With `expectedMarkerSha256`, remove it only when it still holds the generation that
 * was read, so a marker queued by another session in the meantime is left for the next start.
 */
export function clearPendingImport(pendingPath, expectedMarkerSha256) {
  try {
    if (expectedMarkerSha256 !== undefined && documentSha256(readFileSync(pendingPath, 'utf8')) !== expectedMarkerSha256) return;
    unlinkSync(pendingPath);
  } catch {
    // Left for the next start.
  }
}
