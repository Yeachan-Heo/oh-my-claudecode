/**
 * Judgment-point registry - the TypeScript view of the points declared in
 * scripts/lib/jev-points.mjs.
 *
 * Each entry records the point's resolver key, its TypeSafe question sets,
 * and whether it is gate-type (blocking: callers wait on the Jev verdict) or
 * detector-type (non-blocking). The question sets are read from the
 * judgment-point registry (scripts/lib/jev-points.mjs), which also carries
 * the script-side and hooks-module variants of every point. The registry
 * holds declarations only; the requests are sent by scripts/jev-resolve.mjs.
 *
 * Adding a judgment point: one defineJudgmentPoint entry here, the registry
 * entry in scripts/lib/jev-points.mjs, and the script that sends it.
 */

import { JEV_POINTS } from '../../../scripts/lib/jev-points.mjs';
import type { JevPointVariant } from '../../../scripts/lib/jev-points.mjs';
import type { JevQuestions, JudgmentPointName } from './types.js';

/** A registered point's TypeScript question set, as the local wire types. */
function tsQuestionSet(point: string, set = 0): JevQuestions {
  const variant = JEV_POINTS[point].variants.ts as JevPointVariant;
  const questions = variant.questionSets[set];
  if (!questions) throw new Error('[jev] ' + point + ': question set #' + set + ' is not declared');
  return questions as unknown as JevQuestions;
}

/**
 * Point "model-routing" (ticket 04): tier guidance from CLAUDE.md
 * <model_routing> and docs/DELEGATION-ENFORCER.md - haiku for quick lookups,
 * sonnet for standard work, opus for architecture. The "effort" score (0-4)
 * picks the subagent reasoning effort; scripts/pre-tool-enforcer.mjs maps it
 * to low/medium/high/xhigh/max in active mode, capped by OMC_JEV_MAX_EFFORT.
 */
const MODEL_ROUTING_QUESTIONS: JevQuestions = tsQuestionSet('model-routing');

export interface JudgmentPointDefinition {
  /** Resolver key (the `point` argument) - also the registry key. */
  name: string;
  /**
   * Question sets for this point, in resolver-call order. Every set is read
   * from the judgment-point registry.
   */
  questions: readonly (JevQuestions | (() => JevQuestions))[];
  /** Gate-type points (true) wait on the Jev verdict; detector-type do not. */
  blocking: boolean;
}

/** Declare a judgment point. Declaration only - nothing here executes. */
export function defineJudgmentPoint(definition: {
  name: string;
  questions: JevQuestions | (() => JevQuestions) | readonly (JevQuestions | (() => JevQuestions))[];
  blocking: boolean;
}): JudgmentPointDefinition {
  return {
    name: definition.name,
    questions: Array.isArray(definition.questions) ? definition.questions : [definition.questions],
    blocking: definition.blocking,
  };
}

/** The judgment-point registry: name -> declaration. Read by `omc jev status` for the point names. */
export const JUDGMENT_POINTS: Readonly<Record<JudgmentPointName, JudgmentPointDefinition>> = {
  'model-routing': defineJudgmentPoint({ name: 'model-routing', questions: MODEL_ROUTING_QUESTIONS, blocking: false }),
};
