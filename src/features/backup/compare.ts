import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESTORE_INTENT_FILE, RESTORE_RECEIPT_FILE } from './constants.js';
import { sha256Hex } from './format.js';
import type { ParsedBackup } from './types.js';

/** Paths that differ between two sides, sorted. `added` is only in the second side, `removed` only in the first. */
export interface BackupDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/** The SHA-256 of every file of a checked archive, by path. */
export function digestsOfArchive(parsed: ParsedBackup): Map<string, string> {
  return new Map(parsed.files.map((file): [string, string] => [file.path, sha256Hex(file.data)]));
}

/**
 * The SHA-256 of every regular file under a restored directory, by '/'-separated path. The two
 * restore bookkeeping files at the top of the directory are not part of the backup and are left out.
 * Symbolic links are not followed.
 */
export function digestsOfDirectory(directory: string): Map<string, string> {
  const digests = new Map<string, string>();
  const walk = (relDir: string): void => {
    const dir = relDir === '' ? directory : join(directory, relDir);
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (relDir === '' && (entry.name === RESTORE_INTENT_FILE || entry.name === RESTORE_RECEIPT_FILE)) continue;
      if (entry.isDirectory()) {
        walk(relPath);
      } else if (entry.isFile()) {
        digests.set(relPath, sha256Hex(readFileSync(join(directory, ...relPath.split('/')))));
      }
    }
  };
  walk('');
  return digests;
}

export function diffDigests(before: Map<string, string>, after: Map<string, string>): BackupDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [path, digest] of after) {
    const previous = before.get(path);
    if (previous === undefined) added.push(path);
    else if (previous !== digest) changed.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) removed.push(path);
  }
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}
