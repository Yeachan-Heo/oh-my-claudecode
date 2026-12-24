/** Reads and writes CI evidence files. Output files are mode 0600. */

import { chmodSync, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { CiEvidenceError, MAX_DOCUMENT_BYTES } from './canonical.js';

export function writeOwnerOnlyFile(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Reads a secret input: a regular file with a single link and mode 0600. Node reports mode 0666 or 0444 for every
 * file on Windows, so the mode check is skipped there, as in atomic-write.ts.
 */
export function readOwnerOnlyFile(path: string, what: string): string {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    throw new CiEvidenceError(`${what}: cannot read ${path}`);
  }
  if (!info.isFile() || info.nlink !== 1) throw new CiEvidenceError(`${what}: must be a regular file with one link`);
  if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) {
    throw new CiEvidenceError(`${what}: must have mode 0600`);
  }
  return readDocument(path, what);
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
