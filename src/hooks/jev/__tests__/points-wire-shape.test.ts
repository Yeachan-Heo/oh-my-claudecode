import { describe, expect, it } from 'vitest';

import { parseJevConfig } from '../config.js';
import { JEV_POINTS } from '../../../../scripts/lib/jev-points.mjs';
import type { JevQuestions } from '../../../../scripts/lib/jev-points.mjs';
import { resolveExcerptChars, serializeQuestions } from '../../../../scripts/jev-resolve.mjs';

/**
 * Regression cover for #4091: with a valid key every judgment point degraded
 * because the request shape was rejected by the API — capitalized question
 * types (400), Score criteria sent as a map (422), and a default timeout below
 * the observed round-trip. The questions are the ones the hook scripts send
 * (the script variant of the registry), serialized by the script's own function.
 */

function allQuestionSets(): Array<[string, JevQuestions]> {
  const out: Array<[string, JevQuestions]> = [];
  for (const [name, point] of Object.entries(JEV_POINTS)) {
    const variant = point.variants.script;
    if (!variant || !('questionSets' in variant)) continue;
    variant.questionSets.forEach((set, index) => {
      out.push([`${name}#${index}`, set]);
    });
  }
  return out;
}

describe('judgment point wire shape (#4091)', () => {
  it('declares every question type in the lower-case form the API accepts', () => {
    const offenders: string[] = [];
    for (const [label, questions] of allQuestionSets()) {
      for (const [questionName, question] of Object.entries(questions)) {
        if (!['choice', 'score', 'noul'].includes(question.type)) {
          offenders.push(`${label}.${questionName}=${question.type}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('serializes every declared score question to an ordered criteria list', () => {
    let scoreQuestions = 0;
    for (const [, questions] of allQuestionSets()) {
      const wire = serializeQuestions(questions);
      for (const [questionName, question] of Object.entries(questions)) {
        if (question.type !== 'score') continue;
        scoreQuestions += 1;
        expect(wire[questionName]?.criteria).toEqual(Object.values(question.criteria ?? {}));
      }
    }
    expect(scoreQuestions).toBeGreaterThan(0);
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'keeps a question named %s from data as an entry of its own on the wire',
    (name) => {
      const questions = JSON.parse(
        `{"${name}":{"type":"score","instructions":"Rate it.","criteria":{"low":"Low","high":"High"}}}`,
      ) as JevQuestions;
      const wire = serializeQuestions(questions);
      expect(Object.keys(JSON.parse(JSON.stringify(wire)))).toEqual([name]);
      expect(wire[name]?.criteria).toEqual(['Low', 'High']);
    },
  );

  it('defaults the timeout above the observed single-question round-trip', () => {
    expect(parseJevConfig({}).timeoutMs).toBeGreaterThanOrEqual(1000);
    expect(parseJevConfig({ OMC_JEV_TIMEOUT_MS: '8000' }).timeoutMs).toBe(8000);
  });

  it.each(['1e3', '1.5', '2000ms', ' 2000 ', '01', '9007199254740993'])(
    'falls back for malformed numeric env overrides (%s)',
    value => {
      expect(parseJevConfig({ OMC_JEV_TIMEOUT_MS: value }).timeoutMs).toBe(2000);
      expect(resolveExcerptChars('delegation', { OMC_JEV_EXCERPT_CHARS: value })).toBe(200);
    },
  );

  it('accepts canonical positive integer overrides of the timeout and of the excerpt limit', () => {
    expect(parseJevConfig({ OMC_JEV_TIMEOUT_MS: '2500' }).timeoutMs).toBe(2500);
    expect(resolveExcerptChars('delegation', { OMC_JEV_EXCERPT_CHARS: '512' })).toBe(512);
  });

  it('keeps the excerpt default of model-routing whatever the global limit says', () => {
    expect(resolveExcerptChars('model-routing', { OMC_JEV_EXCERPT_CHARS: '512' })).toBe(12000);
  });

  it('keeps the timeout inside the Node timer range', () => {
    expect(parseJevConfig({ OMC_JEV_TIMEOUT_MS: '2147483647' }).timeoutMs).toBe(2_147_483_647);
    expect(parseJevConfig({ OMC_JEV_TIMEOUT_MS: '2147483648' }).timeoutMs).toBe(2000);
  });
});
