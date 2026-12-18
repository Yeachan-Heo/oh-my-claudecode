/**
 * Writes and removes the project files a patch changes. An existing file is replaced with its mode and owner kept
 * (atomicReplaceUserFileSync). A new file is created atomically (atomicWriteFileSync), with `mode` when it is given
 * and with the default mode for new files (0666 less the umask) otherwise.
 */

import { chmodSync, existsSync, statSync, unlinkSync } from 'fs';
import { atomicReplaceUserFileSync, atomicWriteFileSync } from '../../lib/atomic-write.js';

/** Writes `content` to the file at `path`, which is a resolved path inside the project. */
export function writeProjectFile(path: string, content: string | Uint8Array, mode?: number): void {
  if (!existsSync(path)) {
    atomicWriteFileSync(path, content);
    chmodSync(path, mode ?? (0o666 & ~process.umask()));
    return;
  }
  const stats = statSync(path, { bigint: true });
  atomicReplaceUserFileSync(path, content, { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs });
}

/** Removes the file at `path`; a file that is already gone is not an error. */
export function removeProjectFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
