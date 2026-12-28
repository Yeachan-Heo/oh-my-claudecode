/**
 * The read side of the write guard's conflicts. The wiki session hook imports this module, so it must not reach
 * the lifecycle or blacklist code: those load npm packages a plugin cache does not have.
 */
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
export interface OpenConflict {
    /** The two ids, sorted */
    a: string;
    b: string;
}
export declare function sortedPair(a: string, b: string): [string, string];
/** The project memory file at memoryRoot as it is on disk, or null when there is none or it does not parse. */
export declare function readMemorySync(memoryRoot: string): ProjectMemory | null;
/**
 * The open conflicts of a project: each pair once, from either side's flags. Wiki pages are read from root,
 * notes and directives from memoryRoot.
 */
export declare function openConflicts(root: string, memoryRoot?: string): OpenConflict[];
