// Clones the repository references of one project into the reference cache. SessionStart starts it detached
// (scripts/lib/references.mjs startReferenceSyncInBackground); it can also be run by hand with the project path.
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { syncReferences } from './lib/references.mjs';

hardenWindowsExeSearch();
const cwd = process.argv[2];
if (cwd) {
  try {
    syncReferences(cwd, { strict: false });
  } catch {
    // Best-effort: a failed clone is retried after the daily interval, or at once by `omc references sync`.
  }
}
