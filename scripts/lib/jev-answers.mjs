/**
 * Readers of Jev answers: Noul (probability of yes), Choice and Score. One
 * definition of each, shared by the scripts and the TypeScript client. Pure
 * functions with no imports; the types are in jev-answers.d.mts.
 *
 * The readers look at the fields of an answer only. A caller that needs the
 * answer type checks `type` first (jevNoulOf does for Noul).
 */

/** A probability of "yes" at or above this value reads as yes. */
export const NOUL_YES_THRESHOLD = 0.5;

/**
 * The probability of "yes" in a Noul answer: a finite number in 0-1, or a
 * boolean as 1 or 0. Undefined for any other value.
 */
export function noulProbability(answer) {
  const noul = answer?.noul;
  if (typeof noul === 'boolean') return noul ? 1 : 0;
  return typeof noul === 'number' && Number.isFinite(noul) && noul >= 0 && noul <= 1 ? noul : undefined;
}

/**
 * A Noul answer as yes or no: a boolean as it is, a finite number at or above
 * NOUL_YES_THRESHOLD as yes. Null when the value is missing or not finite.
 */
export function noulAsBoolean(answer) {
  const noul = answer?.noul;
  if (typeof noul === 'boolean') return noul;
  if (typeof noul === 'number' && Number.isFinite(noul)) return noul >= NOUL_YES_THRESHOLD;
  return null;
}

/** A Noul answer as yes: a missing or non-finite value reads as no. */
export function noulIsYes(answer) {
  return noulAsBoolean(answer) === true;
}

/** Yes for a probability from noulProbability; undefined is not yes. */
export function isYesProbability(probability) {
  return probability !== undefined && probability >= NOUL_YES_THRESHOLD;
}

/** The choice of an answer in lower case, or undefined when it has none. */
export function choiceOf(answer) {
  const choice = answer?.choice;
  return typeof choice === 'string' ? choice.toLowerCase() : undefined;
}

/** The score of an answer when it is a finite number within [min, max], else undefined. */
export function scoreOf(answer, min, max) {
  const score = answer?.score;
  return typeof score === 'number' && Number.isFinite(score) && score >= min && score <= max ? score : undefined;
}
