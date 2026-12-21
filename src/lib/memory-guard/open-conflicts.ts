/**
 * The read side of the write guard's conflicts. The wiki session hook imports this module, so it must not reach
 * the lifecycle or blacklist code: those load npm packages a plugin cache does not have.
 */

import { existsSync, readFileSync } from 'fs';
import { getWorktreeProjectMemoryPath } from '../worktree-paths.js';
import { resolveProjectMemoryRoot } from '../../hooks/project-memory/root.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { readAllPages } from '../../hooks/wiki/storage.js';
import { memoryItemsOf, wikiIdOf } from './items.js';

export interface OpenConflict {
  /** The two ids, sorted */
  a: string;
  b: string;
}

export function sortedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** The project memory file as it is on disk, or null when there is none or it does not parse. */
export function readMemorySync(root: string): ProjectMemory | null {
  const path = getWorktreeProjectMemoryPath(resolveProjectMemoryRoot(root));
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as ProjectMemory;
  } catch {
    return null;
  }
}

/** The open conflicts of a project: each pair once, from either side's flags. */
export function openConflicts(root: string): OpenConflict[] {
  const pairs = new Map<string, OpenConflict>();
  const add = (id: string, others: readonly string[] | undefined): void => {
    for (const other of others ?? []) {
      const [a, b] = sortedPair(id, other);
      pairs.set(JSON.stringify([a, b]), { a, b });
    }
  };
  for (const page of readAllPages(root)) {
    if (page.frontmatter.conflicted) add(wikiIdOf(page.filename), page.frontmatter.conflict_with);
  }
  const memory = readMemorySync(root);
  if (memory) {
    for (const { id, item } of memoryItemsOf(memory)) {
      if (item.conflicted) add(id, item.conflict_with);
    }
  }
  return [...pairs.values()];
}
