/**
 * Memory utility: what a recalled memory item did to the outcome. Observation rows and the reducer follow
 * `memory_utility_observation_v0` and `memory_utility_reducer_v0` of loopx (Apache-2.0,
 * docs/reference/protocols/reward-memory-utility-projection-v0.md). The strength and confidence values are this
 * module's own (reducer.ts).
 */
export declare const OBSERVATION_SCHEMA = "memory_utility_observation_v0";
export declare const PROJECTION_SCHEMA = "memory_utility_projection_v0";
export declare const REDUCER_VERSION = "memory_utility_reducer_v0";
/** `item`: one memory id; `set`: the complete set of ids that was recalled together. */
export declare const UTILITY_SCOPES: readonly ["item", "set"];
export type UtilityScope = (typeof UTILITY_SCOPES)[number];
export declare const UTILITY_LABELS: readonly ["helpful", "harmful", "neutral", "unknown"];
export type UtilityLabel = (typeof UTILITY_LABELS)[number];
/** Evidence tiers that a producer writes, strongest first. The order is the precedence of the reducer. */
export declare const UTILITY_EVIDENCE: readonly ["owner_correction", "deterministic_effect"];
export type UtilityEvidence = (typeof UTILITY_EVIDENCE)[number];
export interface UtilityObservation {
    schema: typeof OBSERVATION_SCHEMA;
    /** sha256 of the session, the turn, the ids and the outcome; a replay of one observation carries the same id. */
    observation_id: string;
    scope: UtilityScope;
    memory_ids: string[];
    label: UtilityLabel;
    evidence: UtilityEvidence;
    created_at: string;
}
