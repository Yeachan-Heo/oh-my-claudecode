/**
 * Key and value emission guards shared by the editors: every key and value passes the masking-marker check.
 * Ported from openclaw extensions/oc-path/src/oc-path/emit.ts (MIT License).
 */

import type { JsoncEntry } from "./jsonc/ast.js";
import { guardSentinel } from "./sentinel.js";

export function emitJsoncObjectEntries<T>(
  entries: readonly JsoncEntry[],
  parentPath: string,
  emit: (entry: JsoncEntry, path: string) => T,
): T[] {
  return entries.map((entry) => {
    const path = guardedJsoncKeyPath(entry.key, parentPath);
    return emit(entry, path);
  });
}

export function guardedJsoncKeyPath(key: string, parentPath: string): string {
  const path = `${parentPath}/${key}`;
  guardSentinel(key, path);
  return path;
}
