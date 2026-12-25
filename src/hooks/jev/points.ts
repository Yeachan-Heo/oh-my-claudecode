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

const SKILL_TRIGGER_TS_QUESTIONS: JevQuestions = tsQuestionSet('skill-trigger');

/** Point "intent" (ticket 02): Noul over Intent-intake requests. */
const INTENT_QUESTIONS: JevQuestions = tsQuestionSet('intent');

/**
 * Point "loop-continuation" (ticket 03): the resolver logs one Jev answer per
 * shadow line, so the point resolves once per question (Noul, Score); both
 * calls share the same twin decision and iteration state.
 */
const NOUL_QUESTIONS: JevQuestions = tsQuestionSet('loop-continuation');

const SCORE_QUESTIONS: JevQuestions = tsQuestionSet('loop-continuation', 1);

/**
 * Point "model-routing" (ticket 04): tier guidance from CLAUDE.md
 * <model_routing> and docs/DELEGATION-ENFORCER.md - haiku for quick lookups,
 * sonnet for standard work, opus for architecture. The "effort" score (0-4)
 * picks the subagent reasoning effort; scripts/pre-tool-enforcer.mjs maps it
 * to low/medium/high/xhigh/max in active mode, capped by OMC_JEV_MAX_EFFORT.
 */
const MODEL_ROUTING_QUESTIONS: JevQuestions = tsQuestionSet('model-routing');

/**
 * Point "context-pruning" (ticket 05): Score question aligned with the hook's
 * staleness view of context - usage below the warning threshold is fresh, at/
 * above warning is aging, at/above critical is a prune candidate.
 */
const STALENESS_QUESTIONS: JevQuestions = tsQuestionSet('context-pruning');

/** Point "ralph-verdict" (ticket 08): Noul over the completion claim. */
const VERDICT_QUESTIONS: JevQuestions = tsQuestionSet('ralph-verdict');

/** Point "task-size" (ticket 09): Choice over small/medium/large. */
const TASK_SIZE_QUESTIONS: JevQuestions = tsQuestionSet('task-size');

/**
 * Advisory points (ticket 12) — off/shadow only. Answers are context-only
 * and never gate behavior.
 */

/** Point "learner-extraction" (ticket 12): Noul over one assistant message. */
const LEARNER_EXTRACTION_QUESTIONS: JevQuestions = tsQuestionSet('learner-extraction');

/** Point "slop-warning" (ticket 12): Noul over one tool input. */
const SLOP_WARNING_QUESTIONS: JevQuestions = tsQuestionSet('slop-warning');

/** Point "simplifier-trigger" (ticket 12): Noul over one change. */
const SIMPLIFIER_TRIGGER_QUESTIONS: JevQuestions = tsQuestionSet('simplifier-trigger');

/**
 * Point "compaction": Score per tool result at a conversation compaction - how
 * much further work will still need it. Resolved by the Claude Code hooks
 * module hooks/jev-compaction.mjs (a mod cannot import this file, so it reads the
 * question from the registry, scripts/lib/jev-points.mjs; the test in
 * src/__tests__/jev-compaction-module.test.mjs checks that this question is the registry's),
 * not through recordJudgment. Named-only (NAMED_ONLY_POINTS in config.ts):
 * `all` never enables it.
 */
const COMPACTION_QUESTIONS: JevQuestions = tsQuestionSet('compaction');

export interface JudgmentPointDefinition {
  /** Resolver key (the `point` argument) - also the registry key. */
  name: string;
  /**
   * Question sets for this point, in resolver-call order. Most points have
   * exactly one; loop-continuation resolves once per question (Noul, Score),
   * so it declares two. Every set is read from the judgment-point registry.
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
  intent: defineJudgmentPoint({ name: 'intent', questions: INTENT_QUESTIONS, blocking: false }),
  'loop-continuation': defineJudgmentPoint({
    name: 'loop-continuation',
    questions: [NOUL_QUESTIONS, SCORE_QUESTIONS],
    blocking: true,
  }),
  'skill-trigger': defineJudgmentPoint({ name: 'skill-trigger', questions: SKILL_TRIGGER_TS_QUESTIONS, blocking: false }),
  'model-routing': defineJudgmentPoint({ name: 'model-routing', questions: MODEL_ROUTING_QUESTIONS, blocking: false }),
  'context-pruning': defineJudgmentPoint({ name: 'context-pruning', questions: STALENESS_QUESTIONS, blocking: false }),
  'ralph-verdict': defineJudgmentPoint({ name: 'ralph-verdict', questions: VERDICT_QUESTIONS, blocking: true }),
  'task-size': defineJudgmentPoint({ name: 'task-size', questions: TASK_SIZE_QUESTIONS, blocking: false }),
  'learner-extraction': defineJudgmentPoint({
    name: 'learner-extraction',
    questions: LEARNER_EXTRACTION_QUESTIONS,
    blocking: false,
  }),
  'slop-warning': defineJudgmentPoint({ name: 'slop-warning', questions: SLOP_WARNING_QUESTIONS, blocking: false }),
  'simplifier-trigger': defineJudgmentPoint({
    name: 'simplifier-trigger',
    questions: SIMPLIFIER_TRIGGER_QUESTIONS,
    blocking: false,
  }),
  compaction: defineJudgmentPoint({ name: 'compaction', questions: COMPACTION_QUESTIONS, blocking: true }),
  // Declared so the TypeScript channel and the HUD name every registered point. Its questions are the classifier blocks
  // of each content rule file (scripts/lib/content-rule-judge.mjs), so there is no fixed question set here, and nothing
  // records it on this channel: recordJudgment throws for it.
  'content-rule-judge': defineJudgmentPoint({ name: 'content-rule-judge', questions: [], blocking: false }),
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
  /** Index into the point's question sets (loop-continuation's Score call uses 1).
   * Provided to mapHeuristic to allow conditional extraction of the right field. */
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
