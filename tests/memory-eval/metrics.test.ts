import { describe, expect, it } from 'vitest';
import { type EvalHit, type JudgedQuery, type QueryKind, type Split, scoreQueries } from './metrics.js';

const own = (id: string): EvalHit => ({ id, project: 'bakery' });

function judged(
  id: string,
  kind: QueryKind,
  split: Split,
  expected: string[],
  hits: EvalHit[],
  asOf?: string,
): JudgedQuery {
  return {
    query: { id, project: 'bakery', text: id, kind, expected, split, ...(asOf ? { asOf } : {}) },
    hits,
  };
}

/** Hand-counted set of 14 questions; the replaced entry is e1. */
const SET: JudgedQuery[] = [
  judged('q1', 'same-words', 'tune', ['e1'], [own('e1'), own('e2'), own('e3')]), // top three: hit
  judged('q2', 'same-words', 'eval', ['e4'], [own('e2'), own('e5'), own('e6'), own('e4')]), // fourth: miss
  judged('q3', 'same-words', 'eval', ['e7'], [own('e7')]), // hit
  judged('q4', 'inflection-typo', 'tune', ['e8'], []), // miss
  judged('q5', 'inflection-typo', 'eval', ['e9'], [own('e9')]), // hit
  judged('q6', 'other-words', 'eval', ['e10'], [{ id: 'z1', project: 'choir-site' }, own('e10')]), // hit; foreign before own
  judged('q7', 'other-words', 'tune', ['e11'], [own('e11')]), // hit
  judged('q8', 'other-project', 'tune', ['c1'], []), // miss
  judged('q9', 'other-project', 'eval', ['c2'], []), // miss
  judged('q10', 'changed-decision', 'tune', ['e12'], [own('e1'), own('e12')]), // hit; e1 replaced, no asOf
  judged('q11', 'changed-decision', 'eval', ['e1'], [own('e1')], '2025-06-01'), // hit; replaced but asOf
  judged('q12', 'no-answer', 'tune', [], []), // no false answer
  judged('q13', 'no-answer', 'eval', [], [own('e2')]), // false answer
  judged('q14', 'no-answer', 'eval', [], [{ id: 'e3', project: null }]), // false answer; unlabeled
];
const REPLACED = new Set(['e1']);

const ratio = (count: number, total: number) => ({ count, total, rate: total === 0 ? null : count / total });

describe('scoreQueries', () => {
  it('counts the hand-scored set over all questions', () => {
    const metrics = scoreQueries(SET, REPLACED);

    expect(metrics.queries).toBe(14);
    expect(metrics.topThree['same-words']).toEqual(ratio(2, 3));
    expect(metrics.topThree['inflection-typo']).toEqual(ratio(1, 2));
    expect(metrics.topThree['other-words']).toEqual(ratio(2, 2));
    expect(metrics.topThree['other-project']).toEqual(ratio(0, 2));
    expect(metrics.topThree['changed-decision']).toEqual(ratio(1, 1));
    expect(metrics.changedAsOf).toEqual(ratio(1, 1));
    expect(metrics.falseAnswers).toEqual(ratio(2, 3));
    expect(metrics.violations).toEqual({
      unlabeled: 1,
      foreign: 1,
      foreignBeforeOwn: 1,
      replacedAsCurrent: 2,
    });
  });

  it('gives the same rates for the tune split alone', () => {
    const metrics = scoreQueries(SET.filter(j => j.query.split === 'tune'), REPLACED);

    expect(metrics.queries).toBe(6);
    expect(metrics.topThree['same-words']).toEqual(ratio(1, 1));
    expect(metrics.topThree['inflection-typo']).toEqual(ratio(0, 1));
    expect(metrics.topThree['other-words']).toEqual(ratio(1, 1));
    expect(metrics.topThree['other-project']).toEqual(ratio(0, 1));
    expect(metrics.topThree['changed-decision']).toEqual(ratio(1, 1));
    expect(metrics.changedAsOf).toEqual(ratio(0, 0));
    expect(metrics.falseAnswers).toEqual(ratio(0, 1));
    expect(metrics.violations).toEqual({ unlabeled: 0, foreign: 0, foreignBeforeOwn: 0, replacedAsCurrent: 2 });
  });

  it('gives the same rates for the eval split alone', () => {
    const metrics = scoreQueries(SET.filter(j => j.query.split === 'eval'), REPLACED);

    expect(metrics.queries).toBe(8);
    expect(metrics.topThree['same-words']).toEqual(ratio(1, 2));
    expect(metrics.topThree['inflection-typo']).toEqual(ratio(1, 1));
    expect(metrics.topThree['other-words']).toEqual(ratio(1, 1));
    expect(metrics.topThree['other-project']).toEqual(ratio(0, 1));
    expect(metrics.topThree['changed-decision']).toEqual(ratio(0, 0));
    expect(metrics.changedAsOf).toEqual(ratio(1, 1));
    expect(metrics.falseAnswers).toEqual(ratio(2, 2));
    expect(metrics.violations).toEqual({ unlabeled: 1, foreign: 1, foreignBeforeOwn: 1, replacedAsCurrent: 0 });
  });

  it('does not count a replaced entry for a question with asOf', () => {
    const metrics = scoreQueries([SET[10]], REPLACED);

    expect(metrics.violations.replacedAsCurrent).toBe(0);
    expect(metrics.topThree['changed-decision']).toEqual(ratio(0, 0));
    expect(metrics.changedAsOf).toEqual(ratio(1, 1));
  });

  it('counts a hit at the third place as a top-three hit and one at the fourth as a miss', () => {
    const third = scoreQueries([judged('t', 'same-words', 'tune', ['e3'], [own('e1'), own('e2'), own('e3')])], REPLACED);
    const fourth = scoreQueries([judged('f', 'same-words', 'tune', ['e4'], [own('e1'), own('e2'), own('e3'), own('e4')])], REPLACED);

    expect(third.topThree['same-words'].count).toBe(1);
    expect(fourth.topThree['same-words'].count).toBe(0);
  });

  it('counts foreign-before-own only when a foreign hit ranks above an own hit', () => {
    const ownFirst = scoreQueries(
      [judged('o', 'other-words', 'tune', ['e1'], [own('e1'), { id: 'z', project: 'choir-site' }])],
      REPLACED,
    );

    expect(ownFirst.violations.foreign).toBe(1);
    expect(ownFirst.violations.foreignBeforeOwn).toBe(0);
  });

  it('gives zero counts and null rates for an empty list', () => {
    const metrics = scoreQueries([], new Set<string>());

    expect(metrics).toEqual({
      queries: 0,
      topThree: {
        'same-words': { count: 0, total: 0, rate: null },
        'inflection-typo': { count: 0, total: 0, rate: null },
        'other-words': { count: 0, total: 0, rate: null },
        'other-project': { count: 0, total: 0, rate: null },
        'changed-decision': { count: 0, total: 0, rate: null },
      },
      changedAsOf: { count: 0, total: 0, rate: null },
      falseAnswers: { count: 0, total: 0, rate: null },
      violations: { unlabeled: 0, foreign: 0, foreignBeforeOwn: 0, replacedAsCurrent: 0 },
    });
  });

  it('leaves the rate null for a kind with no questions', () => {
    const metrics = scoreQueries([SET[11]], REPLACED);

    expect(metrics.falseAnswers).toEqual(ratio(0, 1));
    expect(metrics.topThree['same-words']).toEqual({ count: 0, total: 0, rate: null });
  });
});
