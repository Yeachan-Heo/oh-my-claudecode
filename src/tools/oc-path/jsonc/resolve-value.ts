/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/resolve-value.ts (MIT License). */

import {
  isPositionalSeg,
  parseArrayIndexSegment,
  resolvePositionalSeg,
  unquoteSeg,
} from "../oc-path.js";
import type { JsoncEntry, JsoncValue } from "./ast.js";

/**
 * The last entry of each key of one object, as findLast finds it. A find resolves every match again, so one object can be
 * searched once per match: the index is built once per entries list, and a lookup is a hash lookup.
 */
const lastEntryIndex = new WeakMap<readonly JsoncEntry[], ReadonlyMap<string, JsoncEntry>>();

function lastEntryFor(entries: readonly JsoncEntry[], key: string): JsoncEntry | undefined {
  let index = lastEntryIndex.get(entries);
  if (index === undefined) {
    const built = new Map<string, JsoncEntry>();
    for (const entry of entries) {
      built.set(entry.key, entry);
    }
    lastEntryIndex.set(entries, built);
    index = built;
  }
  return index.get(key);
}

export function resolveJsoncValueOcPath(root: JsoncValue, segments: readonly string[]) {
  let current: JsoncValue = root;
  let lastEntry: JsoncEntry | null = null;
  const walked: (string | number)[] = [];

  for (const rawSeg of segments) {
    let seg = unquoteSeg(rawSeg);
    if (rawSeg.length === 0) {
      return null;
    }
    if (isPositionalSeg(rawSeg)) {
      const concrete = resolveJsoncPositionalSegment(current, rawSeg);
      if (concrete !== null) {
        seg = concrete;
      }
    }
    if (current.kind === "object") {
      const entry = lastEntryFor(current.entries, seg);
      if (entry === undefined) {
        return null;
      }
      lastEntry = entry;
      walked.push(seg);
      current = entry.value;
      continue;
    }
    if (current.kind === "array") {
      const idx = parseArrayIndexSegment(seg, current.items.length);
      if (idx === null) {
        return null;
      }
      lastEntry = null;
      walked.push(idx);
      const item = current.items[idx];
      if (item === undefined) {
        return null;
      }
      current = item;
      continue;
    }
    return null;
  }

  if (lastEntry !== null && current === lastEntry.value) {
    return { kind: "object-entry", node: lastEntry, path: walked } as const;
  }
  return { kind: "value", node: current, path: walked } as const;
}

export function resolveJsoncPositionalSegment(node: JsoncValue, seg: string): string | null {
  if (node.kind === "object") {
    const keys = node.entries.map((e) => e.key);
    return resolvePositionalSeg(seg, { indexable: false, size: keys.length, keys });
  }
  if (node.kind === "array") {
    return resolvePositionalSeg(seg, { indexable: true, size: node.items.length });
  }
  return null;
}
