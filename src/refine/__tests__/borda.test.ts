import { mkdtempSync, rmSync, writeFileSync, appendFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bordaRound, bordaSums, MAX_BORDA_RUNS, pickWinner, presentationOrder } from '../borda.js';
import { initRun, loadRun } from '../ledger.js';

let root: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-borda-'));
  const candidate = join(root, 'candidate.md');
  writeFileSync(candidate, 'draft\n');
  runDir = initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('borda points', () => {
  it('gives A 8, AB 6 and B 4 for the three example rankings and picks A', () => {
    const sums = bordaSums([
      ['A', 'AB', 'B'],
      ['A', 'B', 'AB'],
      ['AB', 'A', 'B'],
    ]);
    expect(sums).toEqual({ A: 8, AB: 6, B: 4 });
    expect(pickWinner(sums)).toBe('A');
  });

  it('lets the incumbent A win a tie with AB', () => {
    const sums = bordaSums([
      ['A', 'AB', 'B'],
      ['AB', 'A', 'B'],
    ]);
    expect(sums).toEqual({ A: 5, AB: 5, B: 2 });
    expect(pickWinner(sums)).toBe('A');
  });

  it('refuses a ranking that is not a permutation of the three labels', () => {
    expect(() => bordaSums([['A', 'AB']])).toThrow();
    expect(() => bordaSums([['A', 'AB', 'X']])).toThrow();
  });
});

describe('presentation order from the logged seed', () => {
  it('is a permutation of the three labels and repeats for the same seed', () => {
    const order = presentationOrder(42);
    expect([...order].sort()).toEqual(['A', 'AB', 'B']);
    expect(presentationOrder(42)).toEqual(order);
  });

  it('changes between seeds', () => {
    const orders = new Set(Array.from({ length: 20 }, (_, seed) => presentationOrder(seed).join(',')));
    expect(orders.size).toBeGreaterThan(1);
  });
});

describe('borda round log', () => {
  it('stops converging after two consecutive wins by A', () => {
    const ranks = [
      ['A', 'AB', 'B'],
      ['A', 'B', 'AB'],
    ];
    const first = bordaRound({ runDir, ranks, seed: 1 });
    expect(first.winner).toBe('A');
    expect(first.converged).toBe(false);
    const second = bordaRound({ runDir, ranks, seed: 2 });
    expect(second.converged).toBe(true);
    expect(existsSync(join(runDir, 'borda.jsonl'))).toBe(true);
  });

  it('resets the streak when a round is won by B or AB', () => {
    const aWins = [['A', 'AB', 'B'], ['A', 'B', 'AB']];
    const bWins = [['B', 'AB', 'A'], ['B', 'A', 'AB']];
    expect(bordaRound({ runDir, ranks: aWins, seed: 1 }).streak).toBe(1);
    expect(bordaRound({ runDir, ranks: bWins, seed: 2 }).streak).toBe(0);
    const again = bordaRound({ runDir, ranks: aWins, seed: 3 });
    expect(again.streak).toBe(1);
    expect(again.converged).toBe(false);
  });

  it('refuses a run past the ceiling of 25', () => {
    const row = `${JSON.stringify({ seed: 0, sums: { A: 0, AB: 0, B: 0 }, winner: 'B' })}\n`;
    appendFileSync(join(runDir, 'borda.jsonl'), row.repeat(MAX_BORDA_RUNS));
    expect(MAX_BORDA_RUNS).toBe(25);
    expect(() => bordaRound({ runDir, ranks: [['A', 'AB', 'B']], seed: 3 })).toThrow(/borda-ceiling/);
    expect(readFileSync(join(runDir, 'borda.jsonl'), 'utf8').trim().split('\n')).toHaveLength(25);
  });

  it('records borda-converged as the stop reason after two rounds won by A', () => {
    bordaRound({ runDir, ranks: [['A', 'AB', 'B']], seed: 1 });
    expect(loadRun(runDir).stop).toBeUndefined();
    bordaRound({ runDir, ranks: [['A', 'B', 'AB']], seed: 2 });
    expect(loadRun(runDir).stop?.reason).toBe('borda-converged');
  });

  it('records borda-ceiling as the stop reason at the 25th round, when no round converged', () => {
    for (let run = 1; run <= MAX_BORDA_RUNS; run += 1) bordaRound({ runDir, ranks: [['B', 'AB', 'A']], seed: run });
    expect(loadRun(runDir).stop?.reason).toBe('borda-ceiling');
  });
});

describe('borda ranking labels', () => {
  it('refuses one element that packs the three labels into a single string', () => {
    expect(() => bordaSums([['A,AB,B']])).toThrow(/exactly once/);
  });

  it('refuses a ranking longer than the three labels', () => {
    expect(() => bordaSums([['A', 'AB', 'B', 'A']])).toThrow(/exactly once/);
  });
});
