/**
 * The shared readers of Jev answers (scripts/lib/jev-answers.mjs) against their
 * callers on the script side (jev-shadow, jev-eval, persistent-mode,
 * keyword-detector) and in the TypeScript client. A probability below, at and
 * above the threshold, a boolean, a missing value and a non-finite value read
 * the same way on both sides. Values outside the 0-1 range the API returns
 * differ by the callers' own rules; the test pins that difference.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { comparePair } from '../../scripts/jev-eval.mjs';
import { NOUL_YES_THRESHOLD, choiceOf, isYesProbability, noulAsBoolean, noulIsYes, noulProbability, scoreOf } from '../../scripts/lib/jev-answers.mjs';
import { jevNoulOf } from '../../scripts/lib/jev-shadow.mjs';
import { NOUL_YES_THRESHOLD as REGISTRY_NOUL_YES_THRESHOLD } from '../../scripts/lib/jev-points.mjs';
import { NOUL_YES_THRESHOLD as CLIENT_NOUL_YES_THRESHOLD, noulAnswerIsYes } from '../hooks/jev/client.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const noulAnswer = (noul) => ({ type: 'noul', noul });

// The script-side decision: persistent-mode and keyword-detector read the answer with jevNoulOf and test the probability.
const scriptSaysYes = (answer) => isYesProbability(jevNoulOf({ mode: 'active', answer }, 'question'));

// Values on which the TypeScript client and the script side must give the same yes or no.
const AGREEING = [0.49, 0.5, 0.51, true, false, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

describe('Noul threshold', () => {
  it('is one value for the module, the judgment-point registry and the client', () => {
    expect(REGISTRY_NOUL_YES_THRESHOLD).toBe(NOUL_YES_THRESHOLD);
    expect(CLIENT_NOUL_YES_THRESHOLD).toBe(NOUL_YES_THRESHOLD);
  });

  it('reads a missing probability as not yes', () => {
    expect(isYesProbability(undefined)).toBe(false);
  });
});

describe('script call sites of the yes decisions', () => {
  it('persistent-mode reads the task-complete answer through isYesProbability and keeps no copy of the threshold', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'persistent-mode.mjs'), 'utf8');
    expect(source).toMatch(/isYesProbability\(jevNoulOf\(result, "task_complete"\)\)/);
    expect(source).not.toMatch(/\bnoul\s*>=\s*0\.5\b/);
  });

  it('keyword-detector reads the intent answer through isYesProbability and keeps no copy of the threshold', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'keyword-detector.mjs'), 'utf8');
    expect(source).toMatch(/isYesProbability\(jevNoulOf\(jevResult, 'intent'\)\)/);
    expect(source).not.toMatch(/\bnoul\s*>=\s*0\.5\b/);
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

describe('Noul value missing or not finite', () => {
  it('reads a missing value as no, and as null in the eval shape', () => {
    expect(noulAnswerIsYes({ type: 'noul' })).toBe(false);
    expect(scriptSaysYes({ type: 'noul' })).toBe(false);
    expect(noulAsBoolean({ type: 'noul' })).toBeNull();
    expect(comparePair(true, { type: 'noul' })).toBeNull();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('reads %s as no on both sides, and as null in the eval shape', (noul) => {
    const answer = noulAnswer(noul);
    expect(noulAnswerIsYes(answer)).toBe(false);
    expect(scriptSaysYes(answer)).toBe(false);
    expect(noulAsBoolean(answer)).toBeNull();
    expect(comparePair(true, answer)).toBeNull();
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

describe('pinned residue outside the 0-1 range', () => {
  it('reads 1.5 and 2 as yes in the client and the eval shape, while the script side keeps its heuristic', () => {
    for (const noul of [1.5, 2]) {
      const answer = noulAnswer(noul);
      expect(noulAnswerIsYes(answer), String(noul)).toBe(true);
      expect(noulAsBoolean(answer), String(noul)).toBe(true);
      expect(noulProbability(answer), String(noul)).toBeUndefined();
      expect(scriptSaysYes(answer), String(noul)).toBe(false);
    }
  });

  it('reads -0.2 as no in the client and the eval shape, while the script side keeps its heuristic', () => {
    const answer = noulAnswer(-0.2);
    expect(noulAnswerIsYes(answer)).toBe(false);
    expect(noulAsBoolean(answer)).toBe(false);
    expect(noulProbability(answer)).toBeUndefined();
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
