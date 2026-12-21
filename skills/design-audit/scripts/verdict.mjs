#!/usr/bin/env node
// Mechanical verdict of a design audit against Dieter Rams' ten principles.
//
// Reads a scorecard.json with designExists, checks it, and prints {total, verdict, zeros, keep, note} as JSON. When the
// design exists, the scorecard also carries the ten 0-3 scores and one evidence text per principle; a design that does not
// exist has nothing to score, so its scores and evidence are not read and the total is null. The verdict is read off the
// rule, never off the scorer's preference:
//   NEW     when designExists is false;
//   REFINE  when the total is at least 20 and no principle scored 0;
//   REDESIGN otherwise.
// A zero on a non-load-bearing principle with a total of at least 20 keeps the verdict REDESIGN and sets the note
// 'zero-on-non-load-bearing', so the report says why the sum alone would have read as REFINE.
//
// Ported from the principle list, the 0-3 scale and the verdict rule of claude-mem plugin/skills/design-is/SKILL.md
// (Apache-2.0). Exit code 1 on an invalid scorecard, with the first problem and its principle number on stderr.

import { readFileSync } from 'node:fs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const PRINCIPLES = Array.from({ length: 10 }, (_, i) => i + 1);
const PRINCIPLE_KEYS = PRINCIPLES.map(String);
const PASS_TOTAL = 20;
const LOAD_BEARING = new Set([2, 4, 6]);

class ScorecardError extends Error {}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validate(card) {
  if (!isPlainObject(card)) throw new ScorecardError('scorecard must be a JSON object');
  if (typeof card.designExists !== 'boolean') throw new ScorecardError('designExists must be true or false');
  if (card.designExists === false) return;
  if (!isPlainObject(card.scores)) throw new ScorecardError('scores must be an object keyed "1" to "10"');
  if (!isPlainObject(card.evidence)) throw new ScorecardError('evidence must be an object keyed "1" to "10"');
  for (const key of Object.keys(card.scores)) {
    if (!PRINCIPLE_KEYS.includes(key)) throw new ScorecardError(`scores has unknown principle ${key}`);
  }
  for (const key of Object.keys(card.evidence)) {
    if (!PRINCIPLE_KEYS.includes(key)) throw new ScorecardError(`evidence has unknown principle ${key}`);
  }
  for (const key of PRINCIPLE_KEYS) {
    const score = Object.hasOwn(card.scores, key) ? card.scores[key] : undefined;
    if (score === undefined) throw new ScorecardError(`principle ${key}: score is missing`);
    if (!Number.isInteger(score) || score < 0 || score > 3) {
      throw new ScorecardError(`principle ${key}: score must be an integer from 0 to 3, got ${JSON.stringify(score)}`);
    }
    const text = Object.hasOwn(card.evidence, key) ? card.evidence[key] : undefined;
    if (typeof text !== 'string' || text.trim() === '') throw new ScorecardError(`principle ${key}: evidence is missing or empty`);
  }
}

function judge(card) {
  if (!card.designExists) return { total: null, verdict: 'NEW', zeros: [], keep: [], note: null };

  const total = PRINCIPLES.reduce((sum, n) => sum + card.scores[String(n)], 0);
  const zeros = PRINCIPLES.filter((n) => card.scores[String(n)] === 0);
  const keep = PRINCIPLES.filter((n) => card.scores[String(n)] === 3);

  const verdict = total >= PASS_TOTAL && zeros.length === 0 ? 'REFINE' : 'REDESIGN';

  const blockedBySkippedZero = verdict === 'REDESIGN' && total >= PASS_TOTAL && zeros.length > 0 && zeros.every((n) => !LOAD_BEARING.has(n));
  const note = blockedBySkippedZero ? 'zero-on-non-load-bearing' : null;
  return { total, verdict, zeros, keep, note };
}

function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write('usage: verdict.mjs <scorecard.json>\n');
    return 1;
  }
  let card;
  try {
    card = JSON.parse(readFileSync(argv[0], 'utf8'));
  } catch (error) {
    process.stderr.write(`verdict: cannot read scorecard: ${error.message}\n`);
    return 1;
  }
  try {
    validate(card);
  } catch (error) {
    if (!(error instanceof ScorecardError)) throw error;
    process.stderr.write(`verdict: ${error.message}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(judge(card), null, 2)}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
