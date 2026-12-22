/**
 * Jev request shapes shared by the TypeScript side. The requests themselves
 * are sent by the hook scripts (scripts/jev-resolve.mjs); this module keeps
 * the wire serialization that `omc doctor jev` uses and the default model alias.
 */

import type { JevQuestionDef, JevQuestions } from './types.js';

/** The model alias requested when OMC_JEV_MODEL is unset. */
export const JEV_MODEL = 'jev-latest';

/** A question as the API accepts it: `score` carries an ordered criteria list. */
type WireQuestion = Omit<JevQuestionDef, 'criteria'> & { criteria: Record<string, string> | string[] };

/**
 * Map authored questions onto the wire schema. Criteria are authored as a
 * named map for readability, but `score` questions are rejected with HTTP 422
 * (`Input should be a valid list`) unless the criteria are an ordered list of
 * descriptions from low to high; the answer legend then comes back keyed by
 * index. `choice` and `noul` take the map unchanged.
 */
export function serializeQuestions(questions: JevQuestions): Record<string, WireQuestion> {
  // Question names are keys from data: no prototype, so a name such as __proto__ is an entry of its own.
  const out: Record<string, WireQuestion> = Object.create(null);
  for (const [name, question] of Object.entries(questions)) {
    out[name] = question.type === 'score'
      ? { ...question, criteria: Object.values(question.criteria) }
      : question;
  }
  return out;
}
