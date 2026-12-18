/** Startup pointer to a queued session import (session-import-pointer.mjs). */

export const PENDING_IMPORT_FILE: string;

/** The pointer text naming `documentPath`, or null when it would not fit in 300 bytes. */
export function importPointer(documentPath: string): string | null;

/** The queued import of `importsDir` when its marker names an existing document; a marker naming none is removed. */
export function readPendingImport(importsDir: string): { pendingPath: string; documentPath: string } | null;

/** Remove the marker, best effort. */
export function clearPendingImport(pendingPath: string): void;
