// Tests of the verdict script of the design-audit skill (skills/design-audit/scripts/verdict.mjs): ten principle scores
// and their evidence go in as scorecard.json, the verdict is read off the rule, never off the scorer's wish. Each case runs
// the script in a child process on a scorecard written to a temporary directory; no network and no repository state.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'skills', 'design-audit', 'scripts', 'verdict.mjs');
const dir = mkdtempSync(join(tmpdir(), 'design-audit-verdict-'));
let counter = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function scorecard(scores: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const evidence: Record<string, string> = {};
  for (const key of Object.keys(scores)) evidence[key] = `observed on the audited surface, principle ${key}`;
  return { designExists: true, scores, evidence, ...extra };
}

function uniform(score: number): Record<string, number> {
  const scores: Record<string, number> = {};
  for (let n = 1; n <= 10; n++) scores[String(n)] = score;
  return scores;
}

function run(card: unknown) {
  const file = join(dir, `scorecard-${counter++}.json`);
  writeFileSync(file, typeof card === 'string' ? card : JSON.stringify(card));
  const r = spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function verdictOf(card: unknown) {
  const r = run(card);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as { total: number; verdict: string; zeros: number[]; keep: number[]; note: string | null };
}

describe('design-audit verdict: the rule read off the scores', () => {
  it('ten 2s (sum 20, no zero) is REFINE', () => {
    expect(verdictOf(scorecard(uniform(2)))).toEqual({ total: 20, verdict: 'REFINE', zeros: [], keep: [], note: null });
  });

  it('sum 19 with no zero is REDESIGN', () => {
    const scores = { ...uniform(2), '1': 1 };
    const result = verdictOf(scorecard(scores));
    expect(result.total).toBe(19);
    expect(result.verdict).toBe('REDESIGN');
  });

  it('a zero on a load-bearing principle (6) is REDESIGN even when the sum is 27', () => {
    const result = verdictOf(scorecard({ ...uniform(3), '6': 0 }));
    expect(result).toMatchObject({ total: 27, verdict: 'REDESIGN', zeros: [6], note: null });
  });

  it('a zero on a non-load-bearing principle (1) with sum 27 is REDESIGN with a note', () => {
    const result = verdictOf(scorecard({ ...uniform(3), '1': 0 }));
    expect(result).toMatchObject({ total: 27, verdict: 'REDESIGN', zeros: [1], note: 'zero-on-non-load-bearing' });
  });

  it('keep lists the principles scored 3, in order', () => {
    const result = verdictOf(scorecard({ ...uniform(2), '4': 3, '9': 3 }));
    expect(result.keep).toEqual([4, 9]);
  });

  it('designExists false is NEW whatever the scores say', () => {
    expect(verdictOf(scorecard(uniform(0), { designExists: false })).verdict).toBe('NEW');
    expect(verdictOf(scorecard(uniform(3), { designExists: false })).verdict).toBe('NEW');
  });

  it('designExists false needs no scores or evidence: NEW with a null total', () => {
    expect(verdictOf({ designExists: false, scores: {}, evidence: {} })).toEqual({
      total: null,
      verdict: 'NEW',
      zeros: [],
      keep: [],
      note: null,
    });
    expect(verdictOf({ designExists: false })).toMatchObject({ total: null, verdict: 'NEW' });
  });
});

describe('design-audit verdict: invalid scorecards exit 1 and name the principle', () => {
  it('a score of 4 at principle 3 is refused with the principle number', () => {
    const r = run(scorecard({ ...uniform(2), '3': 4 }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('principle 3');
    expect(r.stdout).toBe('');
  });

  it('a fractional score is refused', () => {
    const r = run(scorecard({ ...uniform(2), '5': 1.5 }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('principle 5');
  });

  it('missing evidence at principle 3 is refused with the principle number', () => {
    const card = scorecard(uniform(2));
    delete (card.evidence as Record<string, string>)['3'];
    const r = run(card);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('principle 3');
  });

  it('blank evidence at principle 7 is refused', () => {
    const card = scorecard(uniform(2));
    card.evidence['7'] = '   ';
    const r = run(card);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('principle 7');
  });

  it('nine principles are refused, not judged on the nine', () => {
    const scores = uniform(3);
    delete (scores as Record<string, number>)['10'];
    const r = run(scorecard(scores));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('principle 10');
  });

  it('an eleventh principle is refused', () => {
    const r = run(scorecard({ ...uniform(3), '11': 3 }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('principle 11');
  });

  it('an eleventh evidence key with valid scores is refused', () => {
    const card = scorecard(uniform(2));
    card.evidence['11'] = 'observed on an extra surface';
    const r = run(card);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('evidence has unknown principle 11');
    expect(r.stdout).toBe('');
  });

  it.each([
    { name: 'a non-object root', card: [], message: 'scorecard must be a JSON object' },
    { name: 'a null root', card: null, message: 'scorecard must be a JSON object' },
    { name: 'a missing designExists', card: {}, message: 'designExists must be true or false' },
    { name: 'a non-boolean designExists', card: { designExists: 'yes' }, message: 'designExists must be true or false' },
    {
      name: 'non-object scores',
      card: { designExists: true, scores: [], evidence: {} },
      message: 'scores must be an object keyed "1" to "10"',
    },
    {
      name: 'non-object evidence',
      card: { designExists: true, scores: uniform(2), evidence: [] },
      message: 'evidence must be an object keyed "1" to "10"',
    },
  ])('rejects $name with exit 1 and an empty stdout', ({ card, message }) => {
    const r = run(card);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.stdout).toBe('');
  });

  it('a scorecard that is not JSON is refused', () => {
    const r = run('{"designExists": true,');
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
  });
});
