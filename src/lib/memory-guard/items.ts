/**
 * Memory items as the write guard sees them: wiki pages (wiki:<slug>), project notes
 * (note:<timestamp>) and user directives (directive:<timestamp>).
 */

import { randomUUID } from 'crypto';
import type { CustomNote, ProjectMemory, UserDirective } from '../../hooks/project-memory/types.js';
import type { WriteCandidate, WriteInput } from './verdict.js';

export type MemoryItem = CustomNote | UserDirective;

/** A request id for a wiki lifecycle operation the guard runs itself. */
export function newRequestId(): string {
  return `memory-guard-${randomUUID()}`;
}

export function wikiIdOf(filename: string): string {
  return `wiki:${filename.replace(/\.md$/, '')}`;
}

export function isWikiId(id: string): boolean {
  return id.startsWith('wiki:');
}

/** The page file of a wiki id. */
export function wikiFilenameOf(id: string): string {
  return `${id.slice('wiki:'.length)}.md`;
}

/** Notes and directives of a project memory, each with its id. The items are the stored objects, so changing them changes the memory. */
export function memoryItemsOf(memory: ProjectMemory): Array<{ id: string; item: MemoryItem }> {
  const notes = Array.isArray(memory.customNotes) ? memory.customNotes : [];
  const directives = Array.isArray(memory.userDirectives) ? memory.userDirectives : [];
  return [
    ...notes.map(item => ({ id: `note:${item.timestamp}`, item: item as MemoryItem })),
    ...directives.map(item => ({ id: `directive:${item.timestamp}`, item: item as MemoryItem })),
  ];
}

export function findMemoryItem(memory: ProjectMemory, id: string): MemoryItem | null {
  return memoryItemsOf(memory).find(entry => entry.id === id)?.item ?? null;
}

/** The input the guard judges for a stored note or directive. */
export function inputOf(item: MemoryItem): WriteInput {
  const candidate = candidateOf('', item);
  return {
    kind: candidate.kind,
    title: candidate.title,
    text: candidate.text,
    tags: candidate.tags,
    category: candidate.category,
  };
}

export function candidateOf(id: string, item: MemoryItem): WriteCandidate {
  if ('directive' in item) {
    return {
      id,
      kind: 'directive',
      title: item.directive,
      text: `${item.directive}\n${item.context}`,
      // A directive has no tags and no category to share: it is judged like an untagged item, by the words it shares.
      tags: [],
      category: null,
    };
  }
  return {
    id,
    kind: 'note',
    title: item.category,
    text: item.content,
    tags: [item.category],
    category: item.category,
  };
}

/** Mark the item `a` as conflicting with `b`, when `a` is in the memory. Only the item's own side is changed. */
export function markConflict(memory: ProjectMemory, a: string, b: string): void {
  const entry = memoryItemsOf(memory).find(candidate => candidate.id === a);
  if (!entry) return;
  entry.item.conflicted = true;
  entry.item.conflict_with = [...new Set([...(entry.item.conflict_with ?? []), b])];
}

/** The body of a wiki page as it was written: without the heading that createPage adds. */
export function wikiBody(content: string): string {
  return content.replace(/^\n# [^\n]*\n\n/, '').replace(/\n$/, '');
}

/** Clear the conflict of the item `a` with `b`. The item is no longer flagged when no other conflict is left. */
export function unmarkConflict(memory: ProjectMemory, a: string, b: string): void {
  const entry = memoryItemsOf(memory).find(candidate => candidate.id === a);
  if (!entry) return;
  const remaining = (entry.item.conflict_with ?? []).filter(id => id !== b);
  if (remaining.length > 0) {
    entry.item.conflict_with = remaining;
  } else {
    delete entry.item.conflict_with;
    delete entry.item.conflicted;
  }
}

/** Remove a note or directive from the memory. */
export function removeMemoryItem(memory: ProjectMemory, id: string): void {
  if (Array.isArray(memory.customNotes)) {
    memory.customNotes = memory.customNotes.filter(note => `note:${note.timestamp}` !== id);
  }
  if (Array.isArray(memory.userDirectives)) {
    memory.userDirectives = memory.userDirectives.filter(directive => `directive:${directive.timestamp}` !== id);
  }
}
