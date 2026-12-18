/** Reads and writes CI evidence files. Output files are mode 0600. */

import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { CiEvidenceError, MAX_DOCUMENT_BYTES } from './canonical.js';

export function writeOwnerOnlyFile(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Reads an evidence document, refusing a missing file or one over the document limit. */
export function readDocument(path: string, what: string): string {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new CiEvidenceError(`${what}: cannot read ${path}`);
  }
  if (size > MAX_DOCUMENT_BYTES) throw new CiEvidenceError(`${what}: larger than ${MAX_DOCUMENT_BYTES} bytes`);
  return readFileSync(path, 'utf8');
}
