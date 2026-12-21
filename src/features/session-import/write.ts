import { mkdirSync, writeFileSync } from 'fs';
import { SessionImportError } from './types.js';

/** A write failure names its path and error code; the CLI prints it as one line instead of a stack trace. */
function writeFailed(path: string, error: unknown): SessionImportError {
  const code = (error as NodeJS.ErrnoException).code ?? 'write error';
  return new SessionImportError('write_failed', `Cannot write ${path}: ${code}`);
}

/** Create the imports directory (owner-only). */
export function makeImportsDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw writeFailed(dir, error);
  }
}

/** Write one file of an import (owner-only). */
export function writeImportFile(path: string, data: string): void {
  try {
    writeFileSync(path, data, { mode: 0o600 });
  } catch (error) {
    throw writeFailed(path, error);
  }
}
