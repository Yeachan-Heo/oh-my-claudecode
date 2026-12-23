/**
 * Project Memory - Deep merge strategy for cross-session sync.
 *
 * Fixes issue #1168: cross-session sync previously used full overwrite
 * (shallow spread) which lost nested fields when merging project memory.
 *
 * This module provides field-level deep merge with array-specific strategies:
 * - Plain objects: recursively merged (new keys added, existing keys deep-merged)
 * - Arrays with identifiable items (objects with identity keys):
 *   deduplicated by identity, newer entries win on conflict
 * - Primitive arrays: union (deduplicated)
 * - Scalars: incoming value wins (last-write-wins at leaf level)
 */

import type { ProjectMemory, CustomNote, UserDirective, HotPath } from '../hooks/project-memory/types.js';
import { directiveId } from '../hooks/project-memory/directive-lifecycle.js';

// ---------------------------------------------------------------------------
// Generic deep-merge utilities
// ---------------------------------------------------------------------------

/**
 * Check if a value is a plain object (not an array, null, Date, etc.).
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  );
}

/**
 * The winner of two directives with one text keeps the offline tuner's fields of both: the rejected corrections (union),
 * the newest check time and the newest confirmation time; the waiting proposal of either copy, unless the rejected list names its text.
 */
function keepTunerFields(winner: UserDirective, a: UserDirective, b: UserDirective): UserDirective {
  const rejected = [...new Set([...(a.rejected ?? []), ...(b.rejected ?? [])])];
  const checkedAt = Math.max(a.checkedAt ?? -Infinity, b.checkedAt ?? -Infinity);
  const confirmedAt = Math.max(a.confirmedAt ?? -Infinity, b.confirmedAt ?? -Infinity);
  // A proposal that already is the directive text was confirmed; a stale copy must not offer it again.
  const proposal = [winner, a, b].find((copy) => (
    copy.provisional && copy.provisional.text !== winner.directive && !rejected.includes(copy.provisional.text)
  ))?.provisional;
  const merged: UserDirective = { ...winner };
  delete merged.provisional;
  return {
    ...merged,
    ...(proposal ? { provisional: proposal } : {}),
    ...(rejected.length > 0 ? { rejected } : {}),
    ...(Number.isFinite(checkedAt) ? { checkedAt } : {}),
    ...(Number.isFinite(confirmedAt) ? { confirmedAt } : {}),
  };
}

/**
 * Deep merge two plain objects. `incoming` values take precedence at leaf level.
 * Arrays are handled by `mergeArrays` with type-aware deduplication.
 *
 * @param base - The existing (on-disk) object
 * @param incoming - The new (incoming) object whose values take precedence
 * @returns A new merged object (neither input is mutated)
 */
export function deepMerge<T extends Record<string, unknown>>(
  base: T,
  incoming: Partial<T>,
): T {
  const result: Record<string, unknown> = { ...base };

  for (const key of Object.keys(incoming)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const baseVal = (base as Record<string, unknown>)[key];
    const incomingVal = (incoming as Record<string, unknown>)[key];

    // Incoming explicitly null/undefined -> take it (intentional clear)
    if (incomingVal === null || incomingVal === undefined) {
      result[key] = incomingVal;
      continue;
    }

    // Both are plain objects -> recurse
    if (isPlainObject(baseVal) && isPlainObject(incomingVal)) {
      result[key] = deepMerge(baseVal, incomingVal);
      continue;
    }

    // Both are arrays -> type-aware merge
    if (Array.isArray(baseVal) && Array.isArray(incomingVal)) {
      result[key] = mergeArrays(key, baseVal, incomingVal);
      continue;
    }

    // Scalar or type mismatch -> incoming wins (last-write-wins)
    result[key] = incomingVal;
  }

  return result as T;
}

// ---------------------------------------------------------------------------
// Array merge strategies
// ---------------------------------------------------------------------------

/**
 * Merge two arrays with field-aware deduplication based on the field name.
 *
 * - `customNotes`: deduplicate by category+content, keep newer timestamp
 * - `userDirectives`: deduplicate by id, falling back to directive text when only one entry has an id (see mergeDirectives); keep the newer copy
 * - `hotPaths`: deduplicate by path, merge access counts
 * - `languages`, `frameworks`: deduplicate by name, incoming wins
 * - `workspaces`, `mainDirectories`, `keyFiles`, `markers`: string union
 * - Default: union by JSON equality
 */
function mergeArrays(fieldName: string, base: unknown[], incoming: unknown[]): unknown[] {
  switch (fieldName) {
    case 'customNotes':
      return mergeByKey(
        base as CustomNote[],
        incoming as CustomNote[],
        (note: CustomNote) => JSON.stringify([note.category, note.content]),
        (a, b) => (b.timestamp >= a.timestamp ? b : a),
      );

    case 'userDirectives':
      return mergeDirectives(base as UserDirective[], incoming as UserDirective[]);

    case 'hotPaths':
      return mergeByKey(
        base as HotPath[],
        incoming as HotPath[],
        (hp: HotPath) => hp.path,
        // Counts decay on each touch, so the newer entry already folds in the older one.
        (a, b) => (b.lastAccessed >= a.lastAccessed ? b : a),
      );

    case 'languages':
    case 'frameworks':
      return mergeByKey(
        base as Array<{ name: string }>,
        incoming as Array<{ name: string }>,
        (item: { name: string }) => item.name,
        (_a, b) => b,
      );

    case 'workspaces':
    case 'mainDirectories':
    case 'keyFiles':
    case 'markers':
      return mergeScalarArray(base as string[], incoming as string[]);

    default:
      return mergeScalarArray(base, incoming);
  }
}

/**
 * Directives are the same entry when their ids match. A directive without id is the same entry as one with an id when its
 * derived id matches (see directiveId), so a copy written before ids existed still finds its entry. Two directives without id
 * are the same entry when their text matches. The copy with the later version time keeps the text (see newerDirective), so a
 * stale copy cannot restore a text that was confirmed later.
 */
function mergeDirectives(base: UserDirective[], incoming: UserDirective[]): UserDirective[] {
  const merged: UserDirective[] = [];
  for (const item of [...base, ...incoming]) {
    const index = findSameDirective(merged, item);
    if (index === -1) {
      merged.push(item);
      continue;
    }
    const existing = merged[index];
    // The id of either copy stays with the merged entry, so later edits by id still reach it.
    const id = existing.id ?? item.id;
    const winner = newerDirective(existing, item);
    merged[index] = keepTunerFields({ ...winner, ...(id ? { id } : {}) }, existing, item);
  }
  return merged;
}

// Entries without id compare by text. Otherwise the ids compare. An entry without id gets the id derived from its timestamp and
// its text; for a copy from before a correction that is the id the entry got when it was created.
function isSameDirective(a: UserDirective, b: UserDirective): boolean {
  if (!a.id && !b.id) return a.directive === b.directive;
  return directiveId(a) === directiveId(b);
}

// When only one of the two has an id and their derived ids differ, the text still identifies the entry: a copy with a newer
// timestamp derives another id than the entry it was copied from.
function findSameDirective(merged: UserDirective[], item: UserDirective): number {
  const index = merged.findIndex((existing) => isSameDirective(existing, item));
  if (index !== -1) return index;
  return merged.findIndex((existing) => Boolean(existing.id) !== Boolean(item.id) && existing.directive === item.directive);
}

// A directive is as new as its text: its timestamp, or the time its correction was confirmed when that is later.
// A copy without timestamp counts as time 0, so its version time is never NaN.
function versionTime(directive: UserDirective): number {
  return Math.max(directive.timestamp ?? 0, directive.confirmedAt ?? 0);
}

// The copy with the later version time wins. Rejecting a proposal does not move the time, so at the same time a copy that is
// not waiting for review wins: a rejected proposal stays rejected.
function newerDirective(a: UserDirective, b: UserDirective): UserDirective {
  const timeA = versionTime(a);
  const timeB = versionTime(b);
  if (timeA !== timeB) return timeB > timeA ? b : a;
  if (a.provisional && !b.provisional) return b;
  if (b.provisional && !a.provisional) return a;
  return b;
}

/**
 * Merge two arrays of objects by a key function.
 * When both arrays contain an item with the same key, `resolve` picks the winner.
 * Order: base items first (updated in place), then new incoming items appended.
 */
function mergeByKey<T>(
  base: T[],
  incoming: T[],
  keyFn: (item: T) => string,
  resolve: (base: T, incoming: T) => T,
): T[] {
  const seen = new Map<string, T>();

  for (const item of base) {
    seen.set(keyFn(item), item);
  }

  for (const item of incoming) {
    const key = keyFn(item);
    const existing = seen.get(key);
    if (existing) {
      seen.set(key, resolve(existing, item));
    } else {
      seen.set(key, item);
    }
  }

  return Array.from(seen.values());
}

/**
 * Merge two scalar arrays via union (deduplicate by JSON string equality).
 */
function mergeScalarArray(base: unknown[], incoming: unknown[]): unknown[] {
  const seen = new Set<string>();
  const result: unknown[] = [];

  for (const item of [...base, ...incoming]) {
    const key = JSON.stringify(item);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Project Memory merge
// ---------------------------------------------------------------------------

/**
 * Merge incoming partial project memory into the existing on-disk memory.
 *
 * Uses deep merge with field-specific array strategies to prevent data loss
 * during cross-session sync. Metadata fields (`version`, `lastScanned`,
 * `projectRoot`) always take the incoming value when provided.
 *
 * @param existing - The current on-disk project memory
 * @param incoming - Partial update from another session or tool call
 * @returns Merged ProjectMemory (new object, inputs not mutated)
 */
export function mergeProjectMemory(
  existing: ProjectMemory,
  incoming: Partial<ProjectMemory>,
): ProjectMemory {
  const merged = deepMerge(
    existing as unknown as Record<string, unknown>,
    incoming as unknown as Record<string, unknown>,
  ) as unknown as ProjectMemory;

  // Ensure metadata fields are sensible after merge
  merged.lastScanned = incoming.lastScanned ?? existing.lastScanned;

  return merged;
}
