/**
 * The reducer: a pure function from the observation rows to one projection. Rules 1 to 6 follow
 * reward-memory-utility-projection-v0.md (loopx, Apache-2.0): an exact replay counts once, different payloads under one
 * id are quarantined, the strongest evidence tier decides the direction, unknown gives no direction, and set evidence is
 * never copied to an item. The strength and confidence values per tier are this module's own; they are not loopx's.
 */

import { createHash } from 'crypto';
import {
  PROJECTION_SCHEMA,
  REDUCER_VERSION,
  UTILITY_EVIDENCE,
  type UtilityEvidence,
  type UtilityLabel,
  type UtilityObservation,
} from './types.js';

/** Per tier: how strong a directional observation is (utility = direction x strength) and how sure the tier is. */
const TIER: Record<UtilityEvidence, { strength: number; confidence: number }> = {
  owner_correction: { strength: 0.8, confidence: 0.9 },
  controlled_replay: { strength: 0.6, confidence: 0.8 },
  deterministic_effect: { strength: 0.5, confidence: 0.6 },
  evaluator_inference: { strength: 0.3, confidence: 0.4 },
  insufficient: { strength: 0, confidence: 0.2 },
};

/** An item is attenuated (kept out of automatic recall, not deleted) at this utility or lower, with this confidence or more. */
export const ATTENUATE_UTILITY = -0.5;
export const ATTENUATE_CONFIDENCE = 0.6;

/** Rank factor = clamp(1 + FACTOR_WEIGHT x utility x confidence, FACTOR_MIN, FACTOR_MAX). */
const FACTOR_WEIGHT = 0.5;
const FACTOR_MIN = 0.5;
const FACTOR_MAX = 1.5;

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
export function reducerIdentity(): string {
  return createHash('sha256').update(JSON.stringify({
    version: REDUCER_VERSION,
    tiers: TIER,
    order: UTILITY_EVIDENCE,
    attenuate: [ATTENUATE_UTILITY, ATTENUATE_CONFIDENCE],
    factor: [FACTOR_WEIGHT, FACTOR_MIN, FACTOR_MAX],
  })).digest('hex');
}

/** The rank factor of an item with this utility and confidence. */
export function rankFactor(utility: number, confidence: number): number {
  return clamp(1 + FACTOR_WEIGHT * utility * confidence, FACTOR_MIN, FACTOR_MAX);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The payload of a row: what must match for two rows with one id to be the same delivery. */
function payloadKey(row: UtilityObservation): string {
  return JSON.stringify([row.scope, [...row.memory_ids].sort(), row.label, row.evidence]);
}

function subjectOf(row: UtilityObservation): { key: string; kind: 'item' | 'set' } | null {
  if (row.scope === 'item') return { key: `item:${row.memory_ids[0]}`, kind: 'item' };
  if (row.scope === 'set') return { key: `set:${JSON.stringify([...row.memory_ids].sort())}`, kind: 'set' };
  return null;
}

function isDirectional(label: UtilityLabel): boolean {
  return label === 'helpful' || label === 'harmful';
}

function summarize(key: string, kind: 'item' | 'set', rows: UtilityObservation[]): UtilitySubject {
  const tier = UTILITY_EVIDENCE.find(evidence => rows.some(row => row.evidence === evidence)) ?? 'insufficient';
  const top = rows.filter(row => row.evidence === tier);
  const weaker = rows.filter(row => row.evidence !== tier);
  const directional = top.filter(row => isDirectional(row.label));
  const directions = new Set(directional.map(row => row.label));
  const topUnknown = top.some(row => row.label === 'unknown');
  const weakerDirectional = weaker.some(row => isDirectional(row.label));
  // Owner verdicts: the latest one in file order decides, so a later `outdated` replaces an earlier `helpful`.
  const latest = tier === 'owner_correction' ? directional[directional.length - 1]?.label : undefined;

  let label: UtilityLabel;
  let review = false;
  if (latest !== undefined) {
    label = latest;
  } else if (directions.size > 1 || (topUnknown && directions.size === 1)) {
    label = 'unknown';
    review = true;
  } else if (topUnknown) {
    label = 'unknown';
    review = weakerDirectional;
  } else if (directions.size === 1) {
    label = [...directions][0];
  } else {
    label = 'neutral';
  }

  const sign = label === 'helpful' ? 1 : label === 'harmful' ? -1 : 0;
  const utility = clamp(sign * TIER[tier].strength, -1, 1);
  const confidence = TIER[tier].confidence;
  return {
    key,
    kind,
    memory_ids: [...new Set(rows.flatMap(row => row.memory_ids))].sort(),
    label,
    utility,
    confidence,
    evidence: tier,
    support: rows.length,
    attenuated: utility <= ATTENUATE_UTILITY && confidence >= ATTENUATE_CONFIDENCE,
    review_required: review,
  };
}

/**
 * Reduce the rows to subjects. A row whose id appears again with the same payload counts once. An id with two payloads
 * is quarantined: neither is admitted and the projection asks for a review. Set rows make set subjects only.
 */
export function reduceObservations(observations: readonly UtilityObservation[]): UtilityProjection {
  const payloads = new Map<string, string>();
  const admitted = new Map<string, UtilityObservation>();
  const conflicted = new Set<string>();
  for (const row of observations) {
    const payload = payloadKey(row);
    const seen = payloads.get(row.observation_id);
    if (seen === undefined) {
      payloads.set(row.observation_id, payload);
      admitted.set(row.observation_id, row);
    } else if (seen !== payload) {
      conflicted.add(row.observation_id);
    }
  }
  for (const id of conflicted) admitted.delete(id);

  const groups = new Map<string, { kind: 'item' | 'set'; rows: UtilityObservation[] }>();
  for (const row of admitted.values()) {
    const subject = subjectOf(row);
    if (subject === null) continue;
    const group = groups.get(subject.key) ?? { kind: subject.kind, rows: [] };
    group.rows.push(row);
    groups.set(subject.key, group);
  }

  const subjects = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, group]) => summarize(key, group.kind, group.rows));
  return {
    schema: PROJECTION_SCHEMA,
    reducer_identity: reducerIdentity(),
    review_required: conflicted.size > 0 || subjects.some(subject => subject.review_required),
    subjects,
  };
}
