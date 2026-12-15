import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isSameEntryRealpath(entryUrl: string | undefined, moduleUrl: string): boolean {
  if (!entryUrl || entryUrl === moduleUrl) return true;
  try {
    return realpathSync(fileURLToPath(entryUrl)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
