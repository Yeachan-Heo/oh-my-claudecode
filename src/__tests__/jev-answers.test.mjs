/**
 * The shared readers of Jev answers (scripts/lib/jev-answers.mjs) against their
 * callers on the script side (jev-shadow, jev-eval, persistent-mode,
 * keyword-detector) and in the TypeScript client. A probability below, at and
 * above the threshold, a boolean, a missing value and a non-finite value read
 * the same way on both sides. A value outside the 0-1 range is unreadable on
 * every path: null in the eval shape, no in the client, and no probability on
 * the script side, where the caller keeps its heuristic. The test pins those.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { comparePair } from '../../scripts/jev-eval.mjs';
import { NOUL_YES_THRESHOLD, choiceOf, isYesProbability, noulAsBoolean, noulIsYes, noulProbability, scoreOf } from '../../scripts/lib/jev-answers.mjs';
import { jevNoulOf } from '../../scripts/lib/jev-shadow.mjs';
import { LOOP_CONTINUATION_NOUL_YES_THRESHOLD as REGISTRY_LOOP_NOUL_YES_THRESHOLD, noulYesThresholdOf, NOUL_YES_THRESHOLD as REGISTRY_NOUL_YES_THRESHOLD } from '../../scripts/lib/jev-points.mjs';
import { noulAnswerIsYes } from '../hooks/jev/client.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const noulAnswer = (noul) => ({ type: 'noul', noul });

// The script-side decision: persistent-mode and keyword-detector read the answer with jevNoulOf and test the probability.
const scriptSaysYes = (answer) => isYesProbability(jevNoulOf({ mode: 'active', answer }, 'question'));

// Values on which the TypeScript client and the script side must give the same yes or no.
const AGREEING = [0.49, 0.5, 0.51, true, false, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

describe('Noul threshold', () => {
  it('is the same value in the module and the judgment-point registry', () => {
    expect(REGISTRY_NOUL_YES_THRESHOLD).toBe(NOUL_YES_THRESHOLD);
  });

  it('reads a missing probability as not yes, at any threshold', () => {
    expect(isYesProbability(undefined)).toBe(false);
    expect(isYesProbability(undefined, REGISTRY_LOOP_NOUL_YES_THRESHOLD)).toBe(false);
  });

  it('gives loop-continuation its own threshold only on the script state; the TypeScript state and the other points keep 0.5', () => {
    const scriptState = { mode_name: 'ralph', last_assistant_message: 'x' };
    const tsState = { mode_name: 'ralph', continuation_excerpt: 'x', tool_error_tool: null };
    expect(REGISTRY_LOOP_NOUL_YES_THRESHOLD).toBeLessThan(REGISTRY_NOUL_YES_THRESHOLD);
    expect(noulYesThresholdOf('loop-continuation', scriptState)).toBe(REGISTRY_LOOP_NOUL_YES_THRESHOLD);
    expect(noulYesThresholdOf('loop-continuation', tsState)).toBe(REGISTRY_NOUL_YES_THRESHOLD);
    expect(noulYesThresholdOf('loop-continuation', null)).toBe(REGISTRY_NOUL_YES_THRESHOLD);
    expect(noulYesThresholdOf('learner-extraction', scriptState)).toBe(REGISTRY_NOUL_YES_THRESHOLD);
  });

  it('reads 0.33 as yes and 0.32 as no at the script reader; 0.4 stays no at the TypeScript client', () => {
    expect(isYesProbability(0.33, REGISTRY_LOOP_NOUL_YES_THRESHOLD)).toBe(true);
    expect(isYesProbability(0.32, REGISTRY_LOOP_NOUL_YES_THRESHOLD)).toBe(false);
    expect(noulIsYes(noulAnswer(0.4), REGISTRY_LOOP_NOUL_YES_THRESHOLD)).toBe(true);
    expect(noulAnswerIsYes(noulAnswer(0.4))).toBe(false);
  });
});

describe('script call sites of the yes decisions', () => {
  it('persistent-mode reads the task-complete answer through isYesProbability and keeps no copy of the threshold', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'persistent-mode.mjs'), 'utf8');
    expect(source).toMatch(/isYesProbability\(jevNoulOf\(result, "task_complete"\), LOOP_CONTINUATION_NOUL_YES_THRESHOLD\)/);
    expect(source).not.toMatch(/(?:>=|>)\s*0\.5\b/);
  });

  it('keyword-detector keeps no copy of the threshold and no retired intent point (#5039)', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'keyword-detector.mjs'), 'utf8');
    expect(source).not.toMatch(/point: 'intent'/);
    expect(source).not.toMatch(/(?:>=|>)\s*0\.5\b/);
  });
});

describe('Noul probability below, at and above the threshold', () => {
  it.each([
    ['below', 0.49, false],
    ['at', 0.5, true],
    ['above', 0.51, true],
  ])('reads a probability %s the threshold on both sides', (_position, noul, yes) => {
    const answer = noulAnswer(noul);
    expect(noulAnswerIsYes(answer)).toBe(yes);
    expect(noulIsYes(answer)).toBe(yes);
    expect(scriptSaysYes(answer)).toBe(yes);
    expect(noulAsBoolean(answer)).toBe(yes);
    expect(comparePair(true, answer)).toBe(yes);
    expect(comparePair(false, answer)).toBe(!yes);
  });
});

describe('Noul probability at the bounds of 0-1', () => {
  it.each([
    [0, false],
    [1, true],
  ])('reads the bound %s as readable on every path, yes is %s', (noul, yes) => {
    const answer = noulAnswer(noul);
    expect(noulProbability(answer)).toBe(noul);
    expect(noulAsBoolean(answer)).toBe(yes);
    expect(noulAnswerIsYes(answer)).toBe(yes);
    expect(noulIsYes(answer)).toBe(yes);
    expect(scriptSaysYes(answer)).toBe(yes);
    expect(comparePair(true, answer)).toBe(yes);
    expect(comparePair(false, answer)).toBe(!yes);
  });
});

describe('Noul boolean', () => {
  it.each([
    [true, true],
    [false, false],
  ])('reads the boolean %s as %s on both sides', (noul, yes) => {
    const answer = noulAnswer(noul);
    expect(noulAnswerIsYes(answer)).toBe(yes);
    expect(scriptSaysYes(answer)).toBe(yes);
    expect(noulAsBoolean(answer)).toBe(yes);
    expect(noulProbability(answer)).toBe(yes ? 1 : 0);
  });
});

describe('Noul value missing, not finite or outside 0-1', () => {
  it('reads a missing value as no, and as null in the eval shape', () => {
    expect(noulAnswerIsYes({ type: 'noul' })).toBe(false);
    expect(scriptSaysYes({ type: 'noul' })).toBe(false);
    expect(noulAsBoolean({ type: 'noul' })).toBeNull();
    expect(comparePair(true, { type: 'noul' })).toBeNull();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.01, 1.01, 1.5, 2, -0.2])('reads %s as no in the client and as null in the eval shape, with no probability on the script side', (noul) => {
    const answer = noulAnswer(noul);
    expect(noulAnswerIsYes(answer)).toBe(false);
    expect(noulIsYes(answer)).toBe(false);
    expect(noulAsBoolean(answer)).toBeNull();
    expect(noulProbability(answer)).toBeUndefined();
    expect(jevNoulOf({ mode: 'active', answer }, 'question')).toBeUndefined();
    // The script helper maps an absent probability to no; the real caller keeps its heuristic.
    expect(scriptSaysYes(answer)).toBe(false);
    expect(comparePair(true, answer)).toBeNull();
    expect(comparePair(false, answer)).toBeNull();
  });

  it('reads a missing answer as no', () => {
    expect(noulAnswerIsYes(undefined)).toBe(false);
    expect(noulAsBoolean(undefined)).toBeNull();
    expect(noulProbability(undefined)).toBeUndefined();
  });
});

describe('Noul script side and TypeScript client agree', () => {
  it('give the same yes or no for every agreeing input', () => {
    for (const noul of AGREEING) {
      const answer = noulAnswer(noul);
      expect(noulAnswerIsYes(answer), String(noul)).toBe(scriptSaysYes(answer));
    }
  });
});

describe('answers the local decision server marks truncated', () => {
  // The server marks an answer whose state it cut to the token limit. Every reader reads it as no answer, so a caller keeps
  // its heuristic; the same answer without the mark reads as before.
  it('reads a truncated noul as unreadable on every path, and the same answer unmarked as before', () => {
    const cut = { type: 'noul', noul: 0.9, truncated: true };
    expect(noulProbability(cut)).toBeUndefined();
    expect(noulAsBoolean(cut)).toBeNull();
    expect(noulAnswerIsYes(cut)).toBe(false);
    expect(scriptSaysYes(cut)).toBe(false);
    expect(comparePair(true, cut)).toBeNull();
    expect(noulAnswerIsYes({ ...cut, truncated: false })).toBe(true);
  });

  it('reads a truncated choice and score as unreadable', () => {
    expect(choiceOf({ type: 'choice', choice: 'Opus', truncated: true })).toBeUndefined();
    expect(choiceOf({ type: 'choice', choice: 'Opus', truncated: false })).toBe('opus');
    expect(scoreOf({ type: 'score', score: 2, truncated: true }, 0, 4)).toBeUndefined();
    expect(scoreOf({ type: 'score', score: 2, truncated: false }, 0, 4)).toBe(2);
  });
});

describe('Choice and Score readers', () => {
  it('reads a choice in lower case and nothing else', () => {
    expect(choiceOf({ type: 'choice', choice: 'Opus' })).toBe('opus');
    expect(choiceOf({ type: 'choice', choice: 3 })).toBeUndefined();
    expect(choiceOf(undefined)).toBeUndefined();
  });

  it('reads a score within the closed range and nothing else', () => {
    expect(scoreOf({ type: 'score', score: 0 }, 0, 4)).toBe(0);
    expect(scoreOf({ type: 'score', score: 2.5 }, 0, 4)).toBe(2.5);
    expect(scoreOf({ type: 'score', score: 4 }, 0, 4)).toBe(4);
    expect(scoreOf({ type: 'score', score: 5 }, 0, 4)).toBeUndefined();
    expect(scoreOf({ type: 'score', score: -1 }, 0, 4)).toBeUndefined();
    expect(scoreOf({ type: 'score', score: '2' }, 0, 4)).toBeUndefined();
    expect(scoreOf({ type: 'score', score: Number.NaN }, 0, 4)).toBeUndefined();
    expect(scoreOf(undefined, 0, 4)).toBeUndefined();
  });
});
