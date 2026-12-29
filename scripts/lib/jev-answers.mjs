/**
 * Readers of Jev answers: Noul (probability of yes), Choice and Score. One
 * definition of each, shared by the scripts and the TypeScript client. Pure
 * functions with no imports; the types are in jev-answers.d.mts.
 *
 * The readers look at the fields of an answer only. A caller that needs the
 * answer type checks `type` first (jevNoulOf does for Noul). An answer marked
 * `truncated: true` (the local decision server cut the state to its token limit)
 * reads as no answer: the readers return undefined for it, as for a missing field.
 */

/** A probability of "yes" at or above this value reads as yes. */
export const NOUL_YES_THRESHOLD = 0.5;

/**
 * The probability of "yes" in a Noul answer: a finite number in 0-1, or a
 * boolean as 1 or 0. Undefined for any other value.
 */
export function noulProbability(answer) {
  if (answer?.truncated === true) return undefined;
  const noul = answer?.noul;
  if (typeof noul === 'boolean') return noul ? 1 : 0;
  return typeof noul === 'number' && Number.isFinite(noul) && noul >= 0 && noul <= 1 ? noul : undefined;
}

/**
 * A Noul answer as yes or no: a probability from noulProbability at or above
 * NOUL_YES_THRESHOLD as yes, below it as no. Null when the value is unreadable
 * (missing, not finite, or outside 0-1), so the caller cannot compare it.
 */
export function noulAsBoolean(answer) {
  const probability = noulProbability(answer);
  return probability === undefined ? null : probability >= NOUL_YES_THRESHOLD;
}

/**
 * A Noul answer as yes: an unreadable value (missing, not finite, or outside 0-1) reads as no. The threshold is the
 * point's own (default NOUL_YES_THRESHOLD).
 */
export function noulIsYes(answer, threshold = NOUL_YES_THRESHOLD) {
  const probability = noulProbability(answer);
  return probability !== undefined && probability >= threshold;
}

/** Yes for a probability from noulProbability at or above the point's threshold (default NOUL_YES_THRESHOLD); undefined is not yes. */
export function isYesProbability(probability, threshold = NOUL_YES_THRESHOLD) {
  return probability !== undefined && probability >= threshold;
}

/** The choice of an answer in lower case, or undefined when it has none. */
export function choiceOf(answer) {
  if (answer?.truncated === true) return undefined;
  const choice = answer?.choice;
  return typeof choice === 'string' ? choice.toLowerCase() : undefined;
}

/** The score of an answer when it is a finite number within [min, max], else undefined. */
export function scoreOf(answer, min, max) {
  if (answer?.truncated === true) return undefined;
  const score = answer?.score;
  return typeof score === 'number' && Number.isFinite(score) && score >= min && score <= max ? score : undefined;
}
