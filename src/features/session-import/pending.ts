import { writeFileSync } from 'fs';
import { join } from 'path';

/** The marker the next session start reads (scripts/lib/session-import-pointer.mjs). */
export function queuePendingImport(importsDir: string, documentFile: string): void {
  const marker = { schemaVersion: 1, document: documentFile, queuedAt: new Date().toISOString() };
  writeFileSync(join(importsDir, 'pending.json'), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
}
