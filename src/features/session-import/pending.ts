import { readFileSync } from 'fs';
import { join } from 'path';
import { documentSha256, importPointer } from '../../../scripts/lib/session-import-pointer.mjs';
import { writeImportFile } from './write.js';
import { SessionImportError } from './types.js';

/**
 * The marker the next session start reads (scripts/lib/session-import-pointer.mjs). A marker whose pointer would not fit
 * the startup line is refused here: the session start would skip it and never clear it. The marker records the
 * document's sha256, so the session start shows only the document that was queued.
 */
export function queuePendingImport(importsDir: string, documentFile: string): void {
  const documentPath = join(importsDir, documentFile);
  if (importPointer(documentPath) === null) {
    throw new SessionImportError(
      'pointer_too_long',
      `Not queued: the startup pointer to ${documentPath} would not fit its 300-byte limit. The document is written; read it directly, or import from a shorter project path.`,
    );
  }
  const marker = {
    schemaVersion: 1,
    document: documentFile,
    documentSha256: documentSha256(readFileSync(documentPath)),
    queuedAt: new Date().toISOString(),
  };
  writeImportFile(join(importsDir, 'pending.json'), `${JSON.stringify(marker, null, 2)}\n`);
}
