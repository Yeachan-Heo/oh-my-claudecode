/**
 * Open memory conflicts of the write guard, the allowlist of accepted pairs, and the
 * resolutions memory_conflicts applies.
 *
 * A conflict is open while one of its two sides lists the other in conflict_with.
 * Wiki pages keep the flags in their frontmatter; notes and directives keep them in the
 * project memory file, which lives at memoryRoot (the root the project_memory_* tools write to).
 */
import { openConflicts, type OpenConflict } from './open-conflicts.js';
export { openConflicts, type OpenConflict };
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
/** True when these two texts were accepted as coexisting. The acceptance covers these texts only: an edited text is judged again. */
export declare function isAllowedPair(root: string, textA: string, textB: string): boolean;
/**
 * Resolve one open conflict. Each step takes one lock, so the steps are not one transaction:
 * a failure in a later step leaves the earlier ones applied, and the receipts show them.
 * Throws when the pair is not in conflict or the resolution is missing what it needs.
 * Notes and directives are read and changed in memoryRoot; wiki pages in root.
 */
export declare function resolveConflict(root: string, input: ResolveConflictInput, memoryRoot?: string): Promise<string>;
