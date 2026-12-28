/**
 * The stored memory items a write is judged against: active wiki pages and the
 * notes and directives of the project memory.
 */
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { type WriteCandidate, type WriteInput } from './verdict.js';
/** Active wiki pages of the project, read from disk. */
export declare function wikiCandidates(root: string): WriteCandidate[];
/** The candidates for a write. `memory` is the project memory to compare with; undefined loads it from disk. `exclude` drops the item being written (a wiki id or a note or directive id). */
export declare function gatherCandidates(root: string, memoryRoot: string, input: WriteInput, memory: ProjectMemory | null | undefined, exclude?: string): Promise<WriteCandidate[]>;
