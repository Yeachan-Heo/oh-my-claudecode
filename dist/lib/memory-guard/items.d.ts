/**
 * Memory items as the write guard sees them: wiki pages (wiki:<slug>), project notes
 * (note:<timestamp>) and user directives (directive:<timestamp>).
 */
import type { CustomNote, ProjectMemory, UserDirective } from '../../hooks/project-memory/types.js';
import type { WriteCandidate, WriteInput } from './verdict.js';
export type MemoryItem = CustomNote | UserDirective;
/** A request id for a wiki lifecycle operation the guard runs itself. */
export declare function newRequestId(): string;
export declare function wikiIdOf(filename: string): string;
export declare function isWikiId(id: string): boolean;
/** The page file of a wiki id. */
export declare function wikiFilenameOf(id: string): string;
/** Notes and directives of a project memory, each with its id. The items are the stored objects, so changing them changes the memory. */
export declare function memoryItemsOf(memory: ProjectMemory): Array<{
    id: string;
    item: MemoryItem;
}>;
export declare function findMemoryItem(memory: ProjectMemory, id: string): MemoryItem | null;
/** The input the guard judges for a stored note or directive. */
export declare function inputOf(item: MemoryItem): WriteInput;
export declare function candidateOf(id: string, item: MemoryItem): WriteCandidate;
/** Mark the item `a` as conflicting with `b`, when `a` is in the memory. Only the item's own side is changed. */
export declare function markConflict(memory: ProjectMemory, a: string, b: string): void;
/** The body of a wiki page as it was written: without the heading that createPage adds. */
export declare function wikiBody(content: string): string;
/** Clear the conflict of the item `a` with `b`. The item is no longer flagged when no other conflict is left. */
export declare function unmarkConflict(memory: ProjectMemory, a: string, b: string): void;
/** Remove a note or directive from the memory. */
export declare function removeMemoryItem(memory: ProjectMemory, id: string): void;
