/**
 * Jev judgment-point types.
 *
 * Canonical vocabulary: GLOSSARY.md § Jev integration
 * (judgment point, heuristic twin, shadow mode, degraded mode).
 */

/** The judgment points declared by the TypeScript hooks. */
export type JudgmentPointName = 'model-routing';

/**
 * TypeSafe question shapes. The API rejects any other casing with HTTP 400,
 * so these literals are the wire values.
 */
export type JevQuestionType = 'choice' | 'score' | 'noul';

export interface JevQuestionDef {
  type: JevQuestionType;
  instructions?: string;
  /**
   * Criterion name -> description, in declaration order. `choice`/`noul` send
   * this map as-is; `score` is serialized to the ordered description list the
   * API requires (see serializeQuestions in client.ts).
   */
  criteria: Record<string, string>;
}

/** Questions dict: name -> definition. */
export type JevQuestions = Record<string, JevQuestionDef>;
