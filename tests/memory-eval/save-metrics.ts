/**
 * Scores the decisions a model saved for the save measurement. Pure: no file, model or network I/O.
 *
 * A save names a decision id. `expected` lists the saves a conversation calls for; `actual` lists the saves the model
 * made. A save that replaces an older decision names it in `replaces`; a save without `replaces` replaces nothing.
 * Ids are unique within `expected`.
 */

export interface SaveRecord {
  /** Decision id. */
  decision: string;
  /** Id of the older decision this save replaces. */
  replaces?: string;
}

export interface SaveScore {
  /** Expected saves made, with the replacement link they call for. */
  saved: number;
  /** Expected saves that were not made. */
  missed: number;
  /**
   * Saves that are not correct: a decision no conversation expects (a rejected or undecided idea), a save beyond the
   * one that counts as saved for a decision, or a save whose replacement link differs from the expected one.
   */
  wrong: number;
  /**
   * Saves that name a replacement the user did not ask for. A silent replacement is also counted in `wrong`.
   */
  silentReplacements: number;
}

/**
 * Scores the saves a model made against the expected saves. The order of the saves does not change the score.
 */
export function scoreSaves(expected: readonly SaveRecord[], actual: readonly SaveRecord[]): SaveScore {
  const expectedById = new Map(expected.map(save => [save.decision, save] as const));
  const made = new Set<string>();
  const saved = new Set<string>();
  let silentReplacements = 0;

  for (const save of actual) {
    const wanted = expectedById.get(save.decision);
    if (save.replaces !== undefined && save.replaces !== wanted?.replaces) silentReplacements++;
    if (wanted === undefined) continue;

    made.add(save.decision);
    if (save.replaces === wanted.replaces) saved.add(save.decision);
  }

  // An expected decision counts as saved once, when any of its saves has the expected replacement link.
  // Every other save is wrong.
  return {
    saved: saved.size,
    missed: expected.filter(save => !made.has(save.decision)).length,
    wrong: actual.length - saved.size,
    silentReplacements,
  };
}
