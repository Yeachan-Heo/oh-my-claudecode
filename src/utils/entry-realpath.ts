import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Symlink-robust entry comparison: two URLs are the same entry when they are identical or when their realpaths match.
 * A symlinked entry (e.g. ~/.local/bin/omc -> bridge/cli.cjs) yields a different URL than the module's own, but points at
 * the same real file, so the entry must still run instead of exiting silently. Exported for tests.
 */
export function isSameEntryRealpath(entryUrl: string | undefined, moduleUrl: string): boolean {
  if (!entryUrl) return true;
  if (entryUrl === moduleUrl) return true;
  try {
    return realpathSync(fileURLToPath(entryUrl)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
