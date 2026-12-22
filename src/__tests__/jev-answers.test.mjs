/**
 * The shared readers of Jev answers (scripts/lib/jev-answers.mjs) against their
 * callers on the script side (jev-eval, keyword-detector). A probability below,
 * at and above the threshold, a boolean, a missing value and a non-finite value
 * read as the script side reads them. A value outside the 0-1 range is
 * unreadable: null in the eval shape, and no probability on the script side,
 * where the caller keeps its heuristic. The test pins those.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { comparePair } from '../../scripts/jev-eval.mjs';
import { NOUL_YES_THRESHOLD, choiceOf, noulAsBoolean, noulIsYes, noulProbability, scoreOf } from '../../scripts/lib/jev-answers.mjs';
import { NOUL_YES_THRESHOLD as REGISTRY_NOUL_YES_THRESHOLD } from '../../scripts/lib/jev-points.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const noulAnswer = (noul) => ({ type: 'noul', noul });

// Values with the yes or no the script side gives them.
const AGREEING = [[0.49, false], [0.5, true], [0.51, true], [true, true], [false, false], [undefined, false], [Number.NaN, false], [Number.POSITIVE_INFINITY, false], [Number.NEGATIVE_INFINITY, false]];

describe('Noul threshold', () => {
  it('is the same value in the module and the judgment-point registry', () => {
    expect(REGISTRY_NOUL_YES_THRESHOLD).toBe(NOUL_YES_THRESHOLD);
  });

  it('reads a missing answer as not yes', () => {
    expect(noulIsYes(undefined)).toBe(false);
  });
});

describe('script call sites of the yes decisions', () => {
  it('keyword-detector keeps no copy of the threshold and no retired intent point (#5039)', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'keyword-detector.mjs'), 'utf8');
    expect(source).not.toMatch(/point: 'model-routing'/);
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
    expect(noulIsYes(answer)).toBe(yes);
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
    expect(noulIsYes(answer)).toBe(yes);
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
    expect(noulIsYes(answer)).toBe(yes);
    expect(noulAsBoolean(answer)).toBe(yes);
    expect(noulProbability(answer)).toBe(yes ? 1 : 0);
  });
});

describe('Noul value missing, not finite or outside 0-1', () => {
  it('reads a missing value as no, and as null in the eval shape', () => {
    expect(noulIsYes({ type: 'noul' })).toBe(false);
    expect(noulAsBoolean({ type: 'noul' })).toBeNull();
    expect(comparePair(true, { type: 'noul' })).toBeNull();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.01, 1.01, 1.5, 2, -0.2])('reads %s as no on the script side and as null in the eval shape, with no probability on the script side', (noul) => {
    const answer = noulAnswer(noul);
    expect(noulIsYes(answer)).toBe(false);
    expect(noulAsBoolean(answer)).toBeNull();
    expect(noulProbability(answer)).toBeUndefined();
    // noulIsYes maps an unreadable value to no; the real script caller keeps its heuristic.
    expect(comparePair(true, answer)).toBeNull();
    expect(comparePair(false, answer)).toBeNull();
  });

  it('reads a missing answer as no', () => {
    expect(noulAsBoolean(undefined)).toBeNull();
    expect(noulProbability(undefined)).toBeUndefined();
  });
});

describe('Noul yes or no on the script side', () => {
  it.each(AGREEING)('reads %s as %s', (noul, yes) => {
    expect(noulIsYes(noulAnswer(noul))).toBe(yes);
  });
});

describe('answers the local decision server marks truncated', () => {
  // The server marks an answer whose state it cut to the token limit. Every reader reads it as no answer, so a caller keeps
  // its heuristic; the same answer without the mark reads as before.
  it('reads a truncated noul as unreadable on every path, and the same answer unmarked as before', () => {
    const cut = { type: 'noul', noul: 0.9, truncated: true };
    expect(noulProbability(cut)).toBeUndefined();
    expect(noulAsBoolean(cut)).toBeNull();
    expect(noulIsYes(cut)).toBe(false);
    expect(comparePair(true, cut)).toBeNull();
    expect(noulIsYes({ ...cut, truncated: false })).toBe(true);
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
