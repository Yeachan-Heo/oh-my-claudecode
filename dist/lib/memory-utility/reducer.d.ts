/**
 * The reducer: a pure function from the observation rows to one projection. Rules 1 to 6 follow
 * reward-memory-utility-projection-v0.md (loopx, Apache-2.0): an exact replay counts once, different payloads under one
 * id are quarantined, the strongest evidence tier decides the direction, unknown gives no direction, and set evidence is
 * never copied to an item. The strength and confidence values per tier are this module's own; they are not loopx's.
 */
import { PROJECTION_SCHEMA, type UtilityEvidence, type UtilityLabel, type UtilityObservation } from './types.js';
/** An item is attenuated (kept out of automatic recall, not deleted) at this utility or lower, with this confidence or more. */
export declare const ATTENUATE_UTILITY = -0.5;
export declare const ATTENUATE_CONFIDENCE = 0.6;
export interface UtilitySubject {
    /** `item:<memory id>` or `set:<JSON of the sorted ids>`. */
    key: string;
    kind: 'item' | 'set';
    memory_ids: string[];
    label: UtilityLabel;
    utility: number;
    confidence: number;
    /** The evidence tier that decided the label. */
    evidence: UtilityEvidence;
    /** Observations counted for the subject. */
    support: number;
    attenuated: boolean;
    review_required: boolean;
}
export interface UtilityProjection {
    schema: typeof PROJECTION_SCHEMA;
    reducer_identity: string;
    review_required: boolean;
    subjects: UtilitySubject[];
}
/** sha256 of the reducer version and of its parameters: a projection built with other parameters is rejected. */
export declare function reducerIdentity(): string;
/** The rank factor of an item with this utility and confidence. */
export declare function rankFactor(utility: number, confidence: number): number;
/**
 * Reduce the rows to subjects. A row whose id appears again with the same payload counts once. An id with two payloads
 * is quarantined: neither is admitted and the projection asks for a review. Set rows make set subjects only.
 */
export declare function reduceObservations(observations: readonly UtilityObservation[]): UtilityProjection;
