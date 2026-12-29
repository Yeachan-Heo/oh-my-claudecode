/**
 * The projection file .omc/memory/utility/projection.json: a copy of the reducer's output, rewritten after every recorded
 * observation for reading by hand. Nothing reads the copy back: every reader reduces the observation rows.
 */
import { type UtilityProjection } from './reducer.js';
export declare function projectionPath(root: string): string;
/**
 * Reduce every stored observation and write the copy. The read and the write run under one lock, so a rebuild
 * that read the rows before another rebuild's write cannot overwrite that write with the older rows. When the lock
 * is held past its timeout this throws and leaves the copy as it was.
 */
export declare function rebuildProjection(root: string): UtilityProjection;
/**
 * The projection of the stored rows, reduced now. The file copy is never read, so a copy that is missing, corrupt,
 * written by another reducer or older than the rows can neither read as "no data" nor change the answer.
 */
export declare function loadProjection(root: string): UtilityProjection;
export interface UtilityEffect {
    /** Multiplier of the item's rank score in wiki_query. */
    factor: number;
    /** Kept out of automatic recall; the page itself is not changed. */
    attenuated: boolean;
}
/** The effect of each item subject, by memory id, from loadProjection. Set subjects are reported, never applied to an item. */
export declare function utilityEffects(root: string): Map<string, UtilityEffect>;
