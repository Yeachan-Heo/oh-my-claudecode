/** Startup pointer to a queued session import (session-import-pointer.mjs). */

export const PENDING_IMPORT_FILE: string;

/** The pointer text naming `documentPath`, or null when it would not fit in 300 bytes. */
export function importPointer(documentPath: string): string | null;

/** The sha256 hex digest of a document's bytes, as the marker records it. */
export function documentSha256(bytes: Uint8Array | string): string;

/**
 * The queued import of `importsDir` when its marker is fresh (queued within 24 hours) and its document is an intact regular
 * file; any other marker is removed.
 */
export function readPendingImport(
  importsDir: string,
  nowMs?: number,
): { pendingPath: string; documentPath: string; markerSha256: string } | null;

/** Remove the marker, best effort; with an expected digest, only while it still holds that generation. */
export function clearPendingImport(pendingPath: string, expectedMarkerSha256?: string): void;
