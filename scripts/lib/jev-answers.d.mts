/**
 * Types for scripts/lib/jev-answers.mjs. The readers look at the fields of an
 * answer only; the answer type is not checked here.
 */

/** The fields the readers look at in a Jev answer. */
export interface JevAnswerFields {
  type?: unknown;
  noul?: unknown;
  choice?: unknown;
  score?: unknown;
  truncated?: unknown;
}

/** A Jev answer, or the lack of one. */
export type JevAnswerInput = JevAnswerFields | null | undefined;

/** A probability of "yes" at or above this value reads as yes. */
export const NOUL_YES_THRESHOLD: number;

/** The probability of "yes" in a Noul answer (0-1), a boolean as 1 or 0; undefined otherwise, and for an answer marked truncated. */
export function noulProbability(answer: JevAnswerInput): number | undefined;

/** A Noul answer as yes or no; null when the value is unreadable (missing, not finite, or outside 0-1). */
export function noulAsBoolean(answer: JevAnswerInput): boolean | null;

/** A Noul answer as yes; an unreadable value (missing, not finite, or outside 0-1) reads as no. The threshold is the point's own. */
export function noulIsYes(answer: JevAnswerInput, threshold?: number): boolean;

/** Yes for a probability from noulProbability at or above the point's threshold; undefined is not yes. */
export function isYesProbability(probability: number | undefined, threshold?: number): boolean;

/** The choice of an answer in lower case, or undefined (also for an answer marked truncated). */
export function choiceOf(answer: JevAnswerInput): string | undefined;

/** The score of an answer when it is a finite number within [min, max], or undefined (also for an answer marked truncated). */
export function scoreOf(answer: JevAnswerInput, min: number, max: number): number | undefined;
