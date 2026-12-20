/**
 * Memory utility: what a recalled memory item did to the outcome. Observation rows and the reducer follow
 * `memory_utility_observation_v0` and `memory_utility_reducer_v0` of loopx (Apache-2.0,
 * docs/reference/protocols/reward-memory-utility-projection-v0.md). The strength and confidence values are this
 * module's own (reducer.ts).
 */

export const OBSERVATION_SCHEMA = 'memory_utility_observation_v0';
export const PROJECTION_SCHEMA = 'memory_utility_projection_v0';
export const REDUCER_VERSION = 'memory_utility_reducer_v0';

/** `item`: one memory id; `set`: the complete set of ids that was recalled together; `none`: lineage only. */
export const UTILITY_SCOPES = ['item', 'set', 'none'] as const;
export type UtilityScope = (typeof UTILITY_SCOPES)[number];

export const UTILITY_LABELS = ['helpful', 'harmful', 'neutral', 'unknown'] as const;
export type UtilityLabel = (typeof UTILITY_LABELS)[number];

/** Evidence tiers, strongest first. The order is the precedence of the reducer. */
export const UTILITY_EVIDENCE = [
  'owner_correction',
  'controlled_replay',
  'deterministic_effect',
  'evaluator_inference',
  'insufficient',
] as const;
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
