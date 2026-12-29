/**
 * Memory utility: what a recalled memory item did to the outcome. Observation rows and the reducer follow
 * `memory_utility_observation_v0` and `memory_utility_reducer_v0` of loopx (Apache-2.0,
 * docs/reference/protocols/reward-memory-utility-projection-v0.md). The strength and confidence values are this
 * module's own (reducer.ts).
 */
export const OBSERVATION_SCHEMA = 'memory_utility_observation_v0';
export const PROJECTION_SCHEMA = 'memory_utility_projection_v0';
export const REDUCER_VERSION = 'memory_utility_reducer_v0';
/** `item`: one memory id; `set`: the complete set of ids that was recalled together. */
export const UTILITY_SCOPES = ['item', 'set'];
export const UTILITY_LABELS = ['helpful', 'harmful', 'neutral', 'unknown'];
/** Evidence tiers that a producer writes, strongest first. The order is the precedence of the reducer. */
export const UTILITY_EVIDENCE = [
    'owner_correction',
    'deterministic_effect',
];
