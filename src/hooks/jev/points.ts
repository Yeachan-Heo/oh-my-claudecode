/**
 * Judgment-point registry - the single place a judgment point is declared.
 *
 * Each entry records the point's resolver key, its TypeSafe question sets,
 * and whether it is gate-type (blocking: callers wait on the Jev verdict) or
 * detector-type (non-blocking: the twin returns immediately, the Jev call
 * settles in the background). The question sets are read from the
 * judgment-point registry (scripts/lib/jev-points.mjs), which also carries
 * the script-side and hooks-module variants of every point. The registry
 * holds declarations only; the one execution path stays resolveJudgment
 * (resolver.ts), reached through recordJudgment below.
 *
 * Adding a judgment point (the ticket #8 precondition): one
 * defineJudgmentPoint entry here plus a thin recorder in the owning module -
 * no copied module.
 */

import { JEV_POINTS } from '../../../scripts/lib/jev-points.mjs';
import type { JevPointVariant } from '../../../scripts/lib/jev-points.mjs';
import { resolveJudgment } from './resolver.js';
import type { JevAnswer, JevQuestions, JudgmentPointName, ResolveResult } from './types.js';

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

/** The judgment-point registry: name -> declaration. */
export const JUDGMENT_POINTS: Readonly<Record<JudgmentPointName, JudgmentPointDefinition>> = {
  'model-routing': defineJudgmentPoint({ name: 'model-routing', questions: MODEL_ROUTING_QUESTIONS, blocking: false }),
};

/** Look up a declared judgment point. */
export function getJudgmentPoint(name: string): JudgmentPointDefinition {
  const point = JUDGMENT_POINTS[name as JudgmentPointName];
  if (!point) throw new Error('[jev] unknown judgment point: ' + name);
  return point;
}

export interface RecordJudgmentCall<T> {
  /** State the caller wants judged (bounded by the resolver before send/log). */
  state: unknown;
  /** Heuristic twin thunk. Errors propagate (twins must not be masked). */
  twin: () => T;
  /** Maps Jev's answer onto the result type. Only used in active mode. */
  mapAnswer?: (answer: JevAnswer) => T;
  /** Extracts the comparison-relevant heuristic value from the twin result for shadow logging.
   * When not provided, the full twin result is logged as the heuristic.
   * For judgment points with non-primitive twins, this should return the comparable primitive
   * (boolean for noul, string for choice, number for score). */
  mapHeuristic?: (twinResult: T, questionSet?: number) => unknown;
  /** Index into the point's question sets. Provided to mapHeuristic to allow conditional extraction of the right field. */
  questionSet?: number;
  /** Ids of the hook call for the log line (OMC_JEV_LOG_CONTEXT); see ResolveJudgmentArgs.logContext. */
  logContext?: unknown;
  /** Test hook: injected transport. */
  fetchFn?: typeof fetch;
}

/**
 * Record one shadow comparison at a declared judgment point. Thin wrapper
 * over resolveJudgment that fills in the registry's name, questions, and
 * blocking flag; the caller supplies only the call-specific state and twin.
 */
export function recordJudgment<T>(pointName: string, call: RecordJudgmentCall<T>): Promise<ResolveResult<T>> {
  const point = getJudgmentPoint(pointName);
  const questionSet = call.questionSet ?? 0;
  const questions = point.questions[questionSet];
  if (!questions) {
    throw new Error('[jev] ' + pointName + ': question set #' + questionSet + ' is not declared');
  }
  return resolveJudgment<T>({
    point: point.name,
    state: call.state,
    questions: typeof questions === 'function' ? questions() : questions,
    twin: call.twin,
    mapAnswer: call.mapAnswer,
    mapHeuristic: call.mapHeuristic,
    questionSet,
    blocking: point.blocking,
    logContext: call.logContext,
    fetchFn: call.fetchFn,
  });
}
