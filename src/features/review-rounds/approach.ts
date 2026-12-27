/**
 * The approach signal: an advisory note when a review still has a verdict other than APPROVE after the source diff has
 * grown well beyond round 1. It is not a finding and never changes the verdict. The idea follows qwen-code's review
 * rounds (Apache-2.0); the rule is written for OMC.
 */
import type { ReviewVerdict } from '../../tools/review-findings-tools.js';

/** The source diff of the round must be larger than this many lines to count. */
export const APPROACH_MIN_SOURCE_LINES = 100;
/** The source diff must be at least this many times the round-1 diff. */
export const APPROACH_GROWTH_FACTOR = 3;
export const DEFAULT_APPROACH_ROUNDS = 5;

/** The round from which the signal may speak: OMC_REVIEW_APPROACH_ROUNDS, a positive whole number, default 5. */
export function approachRoundsSetting(): number {
  const raw = process.env.OMC_REVIEW_APPROACH_ROUNDS;
  return raw !== undefined && /^[1-9]\d*$/.test(raw) ? Number(raw) : DEFAULT_APPROACH_ROUNDS;
}

export interface ApproachInput {
  verdict: ReviewVerdict;
  round: number;
  approachRounds: number;
  /** The source diff lines of round 1; undefined when no round 1 was recorded. */
  src0: number | undefined;
  srcLines: number;
  /** Findings of this round. A round with none has no defect for the note to point at. */
  findings: number;
}

/** The advisory paragraph, or undefined when the signal does not speak. */
export function approachNote(input: ApproachInput): string | undefined {
  if (input.verdict === 'APPROVE' || input.findings === 0 || input.round < input.approachRounds) return undefined;
  if (input.src0 === undefined || input.src0 <= 0) return undefined;
  if (input.srcLines <= APPROACH_MIN_SOURCE_LINES || input.srcLines < APPROACH_GROWTH_FACTOR * input.src0) return undefined;
  return (
    `The source diff has grown from ${input.src0} to ${input.srcLines} lines since round 1, and this round still has ` +
    `findings. Consider whether the approach needs a rethink before another round of patches. This note is advisory: ` +
    'it is not a finding and does not change the verdict.'
  );
}
