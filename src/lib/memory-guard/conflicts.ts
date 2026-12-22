/**
 * Open memory conflicts of the write guard, the allowlist of accepted pairs, and the
 * resolutions memory_conflicts applies.
 *
 * A conflict is open while one of its two sides lists the other in conflict_with.
 * Wiki pages keep the flags in their frontmatter; notes and directives keep them in the
 * project memory file.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteFileSync } from '../atomic-write.js';
import { getOmcRoot, getWorktreeProjectMemoryPath } from '../worktree-paths.js';
import { assertNotBlacklisted } from './blacklist.js';
import { resolveProjectMemoryRoot } from '../../hooks/project-memory/root.js';
import { loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { isActivePage, readAllPages, readPage, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../hooks/wiki/storage.js';
import { runWikiLifecycle } from '../../hooks/wiki/lifecycle.js';
import {
  candidateOf,
  findMemoryItem,
  isWikiId,
  memoryItemsOf,
  newRequestId,
  removeMemoryItem,
  unmarkConflict,
  wikiBody,
  wikiFilenameOf,
  wikiIdOf,
} from './items.js';

export interface OpenConflict {
  /** The two ids, sorted */
  a: string;
  b: string;
}

export type ConflictResolution = 'revise' | 'contract' | 'allow' | 'confirm';

export interface ResolveConflictInput {
  id: string;
  other: string;
  resolution: ConflictResolution;
  /** revise of a wiki page: the title of the replacement page */
  title?: string;
  /** revise: the text that replaces the item */
  content?: string;
}

interface AllowEntry {
  /** sha256 of one text, the lower of the two hashes */
  a: string;
  /** sha256 of the other text */
  b: string;
  at: string;
}

function sortedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function sameConflict(conflict: OpenConflict, id: string, other: string): boolean {
  const [a, b] = sortedPair(id, other);
  return conflict.a === a && conflict.b === b;
}

/** The project memory file as it is on disk, or null when there is none or it does not parse. */
function readMemorySync(root: string): ProjectMemory | null {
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
  // Ids of the sides that exist and are active. A pair with a side that is gone or superseded is not listed.
  const live = new Set<string>();
  for (const page of readAllPages(root)) {
    if (!isActivePage(page)) continue;
    live.add(wikiIdOf(page.filename));
    if (page.frontmatter.conflicted) add(wikiIdOf(page.filename), page.frontmatter.conflict_with);
  }
  const memory = readMemorySync(root);
  if (memory) {
    for (const { id, item } of memoryItemsOf(memory)) {
      live.add(id);
      if (item.conflicted) add(id, item.conflict_with);
    }
  }
  return [...pairs.values()].filter(({ a, b }) => live.has(a) && live.has(b));
}

// ============================================================================
// Allowlist: a pair of texts that may coexist, by the sha256 of each text
// ============================================================================

function allowlistPath(root: string): string {
  return join(getOmcRoot(root), 'memory', 'conflict-allowlist.json');
}

function readAllowlist(root: string): AllowEntry[] {
  const path = allowlistPath(root);
  if (!existsSync(path)) return [];
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) throw new Error(`${path} is not a JSON array of allowed pairs; repair or remove the file`);
  return parsed as AllowEntry[];
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** True when these two texts were accepted as coexisting. The acceptance covers these texts only: an edited text is judged again. */
export function isAllowedPair(root: string, textA: string, textB: string): boolean {
  const [a, b] = sortedPair(hashText(textA), hashText(textB));
  return readAllowlist(root).some(entry => entry.a === a && entry.b === b);
}

function allowPair(root: string, textA: string, textB: string): void {
  const [a, b] = sortedPair(hashText(textA), hashText(textB));
  const entries = readAllowlist(root);
  if (entries.some(entry => entry.a === a && entry.b === b)) return;
  mkdirSync(dirname(allowlistPath(root)), { recursive: true });
  atomicWriteFileSync(
    allowlistPath(root),
    `${JSON.stringify([...entries, { a, b, at: new Date().toISOString() }], null, 2)}\n`,
  );
}

// ============================================================================
// Resolution
// ============================================================================

/** The text an id stands for: a wiki page's body, or a note's or directive's text. Null when the item is gone. */
function textOf(root: string, id: string): string | null {
  if (isWikiId(id)) {
    const page = readPage(root, wikiFilenameOf(id));
    return page && isActivePage(page) ? wikiBody(page.content) : null;
  }
  const memory = readMemorySync(root);
  const item = memory ? findMemoryItem(memory, id) : null;
  return item ? candidateOf(id, item).text : null;
}

function revisionOf(root: string, id: string): number {
  return readPage(root, wikiFilenameOf(id))?.frontmatter.revision ?? 1;
}

/** Remove the conflict of `id` with `other` from a wiki page. Pages that are gone are left alone. */
function unflagWikiPage(root: string, filename: string, other: string): void {
  withWikiLock(root, () => {
    const page = readPage(root, filename);
    if (!page) return;
    const remaining = (page.frontmatter.conflict_with ?? []).filter(id => id !== other);
    writePageUnsafe(root, {
      ...page,
      frontmatter: { ...page.frontmatter, conflicted: remaining.length > 0, conflict_with: remaining },
    }, { op: 'conflict' });
    updateIndexUnsafe(root);
  });
}

async function updateMemory(root: string, change: (memory: ProjectMemory) => void): Promise<void> {
  const memoryRoot = resolveProjectMemoryRoot(root);
  await withProjectMemoryLock(memoryRoot, async () => {
    const memory = await loadProjectMemory(memoryRoot);
    if (!memory) return;
    change(memory);
    await saveProjectMemory(memoryRoot, memory);
  });
}

async function clearFlags(root: string, id: string, other: string): Promise<void> {
  if (isWikiId(id)) unflagWikiPage(root, wikiFilenameOf(id), other);
  else await updateMemory(root, memory => unmarkConflict(memory, id, other));
}

/** Remove a note or directive, or withdraw a wiki page (nothing is deleted from a wiki page). */
async function withdrawSide(root: string, id: string): Promise<void> {
  if (isWikiId(id)) {
    runWikiLifecycle(root, {
      action: 'withdraw',
      page: wikiFilenameOf(id),
      expectedRevision: revisionOf(root, id),
      requestId: newRequestId(),
      reason: 'memory conflict contracted',
    });
  } else {
    await updateMemory(root, memory => removeMemoryItem(memory, id));
  }
}

/** The kept side replaces the other: a wiki page is superseded, a note or directive is removed. */
async function replaceSide(root: string, kept: string, replaced: string): Promise<void> {
  if (!isWikiId(replaced)) {
    await updateMemory(root, memory => removeMemoryItem(memory, replaced));
  } else if (isWikiId(kept)) {
    runWikiLifecycle(root, {
      action: 'supersede',
      page: wikiFilenameOf(kept),
      replaces: [wikiFilenameOf(replaced)],
      expectedRevision: revisionOf(root, kept),
      requestId: newRequestId(),
      reason: 'memory conflict confirmed',
    });
  } else {
    runWikiLifecycle(root, {
      action: 'withdraw',
      page: wikiFilenameOf(replaced),
      expectedRevision: revisionOf(root, replaced),
      requestId: newRequestId(),
      reason: 'memory conflict confirmed',
    });
  }
}

/**
 * Resolve one open conflict. Each step takes one lock, so the steps are not one transaction:
 * a failure in a later step leaves the earlier ones applied, and the receipts show them.
 * Throws when the pair is not in conflict or the resolution is missing what it needs.
 */
export async function resolveConflict(root: string, input: ResolveConflictInput): Promise<string> {
  const { id, other, resolution } = input;
  if (textOf(root, id) === null || textOf(root, other) === null) {
    throw new Error(`${id} or ${other} is gone or not active; nothing was changed`);
  }
  if (!openConflicts(root).some(conflict => sameConflict(conflict, id, other))) {
    throw new Error(`no open conflict between ${id} and ${other}`);
  }
  switch (resolution) {
    case 'allow': {
      const textA = textOf(root, id);
      const textB = textOf(root, other);
      if (textA === null || textB === null) throw new Error('both sides must exist to allow a conflict');
      allowPair(root, textA, textB);
      await clearFlags(root, id, other);
      await clearFlags(root, other, id);
      return `Allowed ${id} and ${other} to coexist for these texts.`;
    }
    case 'confirm': {
      await replaceSide(root, id, other);
      await clearFlags(root, id, other);
      await clearFlags(root, other, id);
      return `Confirmed ${id}; ${other} is replaced.`;
    }
    case 'contract': {
      await withdrawSide(root, id);
      // A withdrawn wiki page keeps its flags otherwise, and the open list would still show the pair.
      if (isWikiId(id)) await clearFlags(root, id, other);
      await clearFlags(root, other, id);
      return `Contracted ${id}; ${other} is kept.`;
    }
    case 'revise': {
      if (input.content === undefined) throw new Error('revise needs content');
      assertNotBlacklisted(root, [input.title ?? '', input.content]);
      if (isWikiId(id)) {
        if (input.title === undefined) throw new Error('revise of a wiki page needs a title for the replacement');
        runWikiLifecycle(root, {
          action: 'correct',
          page: wikiFilenameOf(id),
          title: input.title,
          content: input.content,
          expectedRevision: revisionOf(root, id),
          requestId: newRequestId(),
          reason: 'memory conflict revised',
        });
      } else {
        const content = input.content;
        await updateMemory(root, memory => {
          const entry = memoryItemsOf(memory).find(candidate => candidate.id === id);
          if (!entry) throw new Error(`${id} is gone; nothing was revised`);
          if ('directive' in entry.item) entry.item.directive = content;
          else entry.item.content = content;
        });
      }
      await clearFlags(root, id, other);
      await clearFlags(root, other, id);
      return `Revised ${id}; ${other} no longer conflicts with it.`;
    }
  }
}
