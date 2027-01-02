/**
 * Scores memory search results for the relevance measurement. Pure: no file or search I/O.
 *
 * A question names the entry ids that a correct answer contains. A hit is one search result in rank order, with the
 * entry id it maps to and the project whose wiki holds its file.
 */

export const QUERY_KINDS = [
  'same-words',
  'inflection-typo',
  'other-words',
  'other-project',
  'changed-decision',
  'no-answer',
] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];

/** Kinds with a correct entry to find. */
export type AnswerKind = Exclude<QueryKind, 'no-answer'>;
const ANSWER_KINDS = QUERY_KINDS.filter((kind): kind is AnswerKind => kind !== 'no-answer');

export const SPLITS = ['tune', 'eval'] as const;
export type Split = (typeof SPLITS)[number];

export interface EvalQuery {
  id: string;
  project: string;
  text: string;
  kind: QueryKind;
  /** Entry ids of a correct answer; empty for no-answer. */
  expected: string[];
  /** Text that the body of each expected entry contains and no other entry does; absent when there are no expected entries. */
  answer?: string;
  /** Date the question is asked for; changed-decision questions may carry one. */
  asOf?: string;
  split: Split;
}

export interface EvalHit {
  /** Entry id the hit maps to. */
  id: string;
  /** Project whose wiki holds the hit's file; null when no project does. */
  project: string | null;
}

export interface JudgedQuery {
  query: EvalQuery;
  /** Hits in rank order. */
  hits: EvalHit[];
}

/** A count over the questions it applies to; `rate` is null when there are none. */
export interface Ratio {
  count: number;
  total: number;
  rate: number | null;
}

export interface MemoryMetrics {
  queries: number;
  /**
   * Share of questions whose expected entry is among the first three hits, per kind. Changed-decision questions with
   * asOf are left out: see changedAsOf.
   */
  topThree: Record<AnswerKind, Ratio>;
  /**
   * Share of changed-decision questions with asOf whose expected entry is among the first three hits. Superseded pages
   * are not indexed (isActivePage), so the expected entry is never a hit: the count is 0 by construction.
   */
  changedAsOf: Ratio;
  /** Share of no-answer questions that returned any hit. */
  falseAnswers: Ratio;
  /** Absolute conditions of the measurement: each count must be zero. */
  violations: {
    /** Hits without a project label. */
    unlabeled: number;
    /**
     * Hits from a project other than the question's. No consent is modelled yet, so every such hit counts.
     */
    foreign: number;
    /** Questions where a foreign hit ranks above a hit of the question's own project. */
    foreignBeforeOwn: number;
    /** Hits of superseded entries returned for a question without asOf. Superseded pages are not indexed: 0 by construction. */
    replacedAsCurrent: number;
  };
}

function emptyRatio(): Ratio {
  return { count: 0, total: 0, rate: null };
}

function settle(ratio: Ratio): Ratio {
  return { ...ratio, rate: ratio.total === 0 ? null : ratio.count / ratio.total };
}

/** Share of ordinary prompts that got a memory hit; `withHit` holds one flag per prompt. */
export function scoreOrdinary(withHit: readonly boolean[]): Ratio {
  return settle({ count: withHit.filter(Boolean).length, total: withHit.length, rate: null });
}

/**
 * Scores judged questions. `replacedIds` holds the entry ids that a later entry supersedes.
 * An empty list gives zero counts and null rates.
 */
export function scoreQueries(judged: readonly JudgedQuery[], replacedIds: ReadonlySet<string>): MemoryMetrics {
  const topThree = Object.fromEntries(ANSWER_KINDS.map(kind => [kind, emptyRatio()])) as Record<AnswerKind, Ratio>;
  const changedAsOf = emptyRatio();
  const falseAnswers = emptyRatio();
  const violations = { unlabeled: 0, foreign: 0, foreignBeforeOwn: 0, replacedAsCurrent: 0 };

  for (const { query, hits } of judged) {
    const top = hits.slice(0, 3).map(hit => hit.id);
    const inTop = query.expected.some(id => top.includes(id));
    if (query.kind === 'no-answer') {
      falseAnswers.total++;
      if (hits.length > 0) falseAnswers.count++;
    } else if (query.kind === 'changed-decision' && query.asOf !== undefined) {
      changedAsOf.total++;
      if (inTop) changedAsOf.count++;
    } else {
      const ratio = topThree[query.kind];
      ratio.total++;
      if (inTop) ratio.count++;
    }

    let foreignSeen = false;
    let ownAfterForeign = false;
    for (const hit of hits) {
      if (hit.project === null) {
        violations.unlabeled++;
      } else if (hit.project !== query.project) {
        violations.foreign++;
        foreignSeen = true;
      } else if (foreignSeen) {
        ownAfterForeign = true;
      }
    }
    if (ownAfterForeign) violations.foreignBeforeOwn++;

    if (query.asOf === undefined) {
      violations.replacedAsCurrent += hits.filter(hit => replacedIds.has(hit.id)).length;
    }
  }

  const settledTop = Object.fromEntries(
    ANSWER_KINDS.map(kind => [kind, settle(topThree[kind])]),
  ) as Record<AnswerKind, Ratio>;
  return {
    queries: judged.length,
    topThree: settledTop,
    changedAsOf: settle(changedAsOf),
    falseAnswers: settle(falseAnswers),
    violations,
  };
}
