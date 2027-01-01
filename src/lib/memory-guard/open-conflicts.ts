/**
 * The read side of the write guard's conflicts. The wiki session hook imports this module, so it must not reach
 * the lifecycle or blacklist code: those load npm packages a plugin cache does not have.
 */

import { existsSync, readFileSync } from 'fs';
import { getWorktreeProjectMemoryPath } from '../worktree-paths.js';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { isActivePage, readAllPages } from '../../hooks/wiki/storage.js';
import { memoryItemsOf, wikiIdOf } from './items.js';

export interface OpenConflict {
  /** The two ids, sorted */
  a: string;
  b: string;
}

export function sortedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/**
 * The memory root a guard call takes when it is given none: the root resolveSessionMemoryRoot gives, as the project_memory_*
 * tools and the session hooks do. Throws with the reason when OMC_MEMORY=1 refuses the directory.
 */
export function sessionMemoryRootOf(root: string): string {
  const session = resolveSessionMemoryRoot(root);
  if (!session.ok) throw new Error(`Memory location refused: ${session.reason}`);
  return session.root;
}

/** The project memory file at memoryRoot as it is on disk, or null when there is none or it does not parse. */
export function readMemorySync(memoryRoot: string): ProjectMemory | null {
  const path = getWorktreeProjectMemoryPath(memoryRoot);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as ProjectMemory;
  } catch {
    return null;
  }
}

/**
 * The open conflicts of a project: each pair once, from either side's flags. Wiki pages are read from root,
 * notes and directives from memoryRoot.
 */
export function openConflicts(root: string, memoryRoot: string = sessionMemoryRootOf(root)): OpenConflict[] {
  const pairs = new Map<string, OpenConflict>();
  const add = (id: string, others: readonly string[] | undefined): void => {
    for (const other of others ?? []) {
      const [a, b] = sortedPair(id, other);
      pairs.set(JSON.stringify([a, b]), { a, b });
    }
  };
  // Ids of the sides that exist and are active. A pair with a side that is gone or superseded is not listed.
  const live = new Set<string>();
  for (const page of readAllPages(root)) {
    if (!isActivePage(page)) continue;
    live.add(wikiIdOf(page.filename));
    if (page.frontmatter.conflicted) add(wikiIdOf(page.filename), page.frontmatter.conflict_with);
  }
  const memory = readMemorySync(memoryRoot);
  if (memory) {
    for (const { id, item } of memoryItemsOf(memory)) {
      live.add(id);
      if (item.conflicted) add(id, item.conflict_with);
    }
  }
  return [...pairs.values()].filter(({ a, b }) => live.has(a) && live.has(b));
}
