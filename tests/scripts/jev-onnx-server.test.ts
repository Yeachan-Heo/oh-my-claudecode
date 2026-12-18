// Local Jev decision server (`omc jev-onnx serve`): answers, the HTTP contract, the model catalog and the probe.
// The classifier is a fake in every test: no model file, no native runtime and no network is touched.
import { describe, it, expect } from 'vitest';
import { scoreOf } from '../../scripts/lib/jev-answers.mjs';
import { answerFor, classifiedText, instructionsText, questionLabels, JevOnnxInputError } from '../../scripts/lib/jev-onnx/answers.mjs';

describe('answers of the local decision server', () => {
  it('answers a choice with the most probable criterion name, its probabilities and its confidence', () => {
    const question = { type: 'choice', criteria: { small: 'tiny change', large: 'big change' } };
    expect(questionLabels(question).labels).toEqual(['small', 'large']);
    expect(answerFor(question, [0.8, 0.2])).toEqual({
      type: 'choice',
      choice: 'small',
      probabilities: { small: 0.8, large: 0.2 },
      confidence: 0.8,
    });
  });

  it('answers a noul with the probability of true', () => {
    const question = { type: 'noul', criteria: { true: 'The user asks for a change.', false: 'The user asks nothing.' } };
    expect(answerFor(question, [0.7, 0.3])).toEqual({ type: 'noul', noul: 0.7 });
  });

  it('answers a score with the expected zero-based index of the ordered criteria, on the scale scoreOf reads', () => {
    const question = {
      type: 'score',
      criteria: ['level 0', 'level 1', 'level 2', 'level 3', 'level 4'],
    };
    const answer = answerFor(question, [0, 0, 0.5, 0.5, 0]);
    expect(answer).toEqual({ type: 'score', score: 2.5, confidence: 0.5 });
    expect(scoreOf(answer, 0, 4)).toBe(2.5);
  });

  it('reads a score whose criteria are a map in declaration order', () => {
    const question = { type: 'score', criteria: { low: 'low level', high: 'high level' } };
    expect(questionLabels(question).labels).toEqual(['low level', 'high level']);
    expect(answerFor(question, [0.25, 0.75]).score).toBeCloseTo(0.75, 12);
  });

  it('rescales a distribution whose sum is off one, and rejects one that cannot be a distribution', () => {
    const question = { type: 'choice', criteria: { a: 'first', b: 'second' } };
    expect(answerFor(question, [2, 2]).probabilities).toEqual({ a: 0.5, b: 0.5 });
    expect(() => answerFor(question, [0, 0])).toThrow(/sum to zero/);
    expect(() => answerFor(question, [0.5, Number.NaN])).toThrow(/finite/);
    expect(() => answerFor(question, [1])).toThrow(/count/);
  });

  it('refuses a question it cannot score with an input error', () => {
    const refused: unknown[] = [
      null,
      { type: 'tags', criteria: { a: 'x', b: 'y' } },
      { type: 'choice', criteria: { only: 'one criterion' } },
      { type: 'choice', criteria: { a: '  ', b: 'second' } },
      { type: 'score', criteria: ['same', 'same'] },
      { type: 'noul', criteria: { true: 'yes' } },
      { type: 'noul', criteria: { true: 'yes', false: 'no', maybe: 'maybe' } },
    ];
    for (const question of refused) {
      expect(() => questionLabels(question), JSON.stringify(question)).toThrow(JevOnnxInputError);
    }
  });

  it('reads instructions as a text or as an object of question, compare and focus', () => {
    expect(instructionsText('Judge the task.')).toBe('Judge the task.');
    expect(instructionsText({ question: 'How big is it?', compare: ['small', 'large'], focus: 'Judge the diff.' }))
      .toBe('How big is it?\nCompare: small, large\nJudge the diff.');
    expect(instructionsText(undefined)).toBe('');
    expect(() => instructionsText({ question: 3 })).toThrow(JevOnnxInputError);
  });

  it('cuts the state to the limit and puts the instructions before it', () => {
    expect(classifiedText('Rubric.', { task: 'fix typo' }, 1000)).toBe('Rubric.\n{"task":"fix typo"}');
    expect(classifiedText('', 'abcdefgh', 3)).toBe('abc');
    expect(classifiedText(undefined, null, 100)).toBe('null');
  });
});
