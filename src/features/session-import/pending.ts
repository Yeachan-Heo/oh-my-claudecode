import { writeFileSync } from 'fs';
import { join } from 'path';
import { importPointer } from '../../../scripts/lib/session-import-pointer.mjs';
import { SessionImportError } from './types.js';

/**
 * The marker the next session start reads (scripts/lib/session-import-pointer.mjs). A marker whose pointer would not fit
 * the startup line is refused here: the session start would skip it and never clear it.
 */
export function queuePendingImport(importsDir: string, documentFile: string): void {
  const documentPath = join(importsDir, documentFile);
  if (importPointer(documentPath) === null) {
    throw new SessionImportError(
      'pointer_too_long',
      `Not queued: the startup pointer to ${documentPath} would not fit its 300-byte limit. The document is written; read it directly, or import from a shorter project path.`,
    );
  }
  const marker = { schemaVersion: 1, document: documentFile, queuedAt: new Date().toISOString() };
  writeFileSync(join(importsDir, 'pending.json'), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
}
