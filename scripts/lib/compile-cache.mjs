/**
 * Retention of the Node compile cache of the hooks. scripts/run.cjs gives a hook NODE_COMPILE_CACHE=<home>/.omc/compile-cache unless
 * the user set the variable. SessionStart calls pruneCompileCache() to remove the entries of that directory that were not written for
 * 30 days, and the subdirectories left empty by that. It runs at most once a day (a `.swept` marker in the directory, as the session
 * journal and the Jev sessions do), and it never throws or prints: a failure leaves session start unchanged.
 *
 * Links are never followed. A link inside the directory is removed as a link. A link in place of the directory, or in place of the
 * marker, is not followed either. A directory the user set in NODE_COMPILE_CACHE is never entered, even when it lies inside this one.
 */

import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeRegularFile } from './regular-file.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
export const COMPILE_CACHE_RETENTION_MS = 30 * DAY_MS;
const MARKER = '.swept';

// Removes the entries of `dir` written before `cutoff`, then the subdirectories that are empty afterwards and were not written since
// the cutoff before this pass. `keep` is the user's directory: it is skipped whole.
function sweep(dir, cutoff, keep) {
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (keep !== undefined && resolve(path) === keep) continue;
      if (stat.isDirectory()) {
        removed += sweep(path, cutoff, keep);
        if (stat.mtimeMs < cutoff && readdirSync(path).length === 0) rmdirSync(path);
      } else if (stat.mtimeMs < cutoff) {
        unlinkSync(path);
        removed += 1;
      }
    } catch {
      // Removed or in use by another process: the next day's sweep tries again.
    }
  }
  return removed;
}

/**
 * Removes the old entries of the default compile-cache directory, at most once a day. Returns the number of files removed; 0 when
 * the directory is missing, is not a directory, a sweep ran within the day, or anything fails.
 */
export function pruneCompileCache(now = Date.now()) {
  try {
    const dir = join(homedir(), '.omc', 'compile-cache');
    const root = lstatSync(dir, { throwIfNoEntry: false });
    if (!root || !root.isDirectory()) return 0;

    const marker = join(dir, MARKER);
    const mark = lstatSync(marker, { throwIfNoEntry: false });
    if (mark?.isFile() && now - mark.mtimeMs < DAY_MS) return 0;
    // A link or a directory where the marker belongs: remove the entry itself (never its target), then write a regular file.
    if (mark && !mark.isFile()) unlinkSync(marker);
    writeRegularFile(marker, `${now}\n`);

    // The variable the user set names their own directory. The default directory is the one run.cjs names when the user set none,
    // so a user value equal to it leaves nothing to keep.
    const user = String(process.env.NODE_COMPILE_CACHE ?? '').trim();
    const keep = user === '' || resolve(user) === resolve(dir) ? undefined : resolve(user);
    return sweep(dir, now - COMPILE_CACHE_RETENTION_MS, keep);
  } catch {
    return 0;
  }
}
