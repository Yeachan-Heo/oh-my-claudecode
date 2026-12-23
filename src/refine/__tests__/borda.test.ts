import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bordaRound, bordaSums, MAX_BORDA_RUNS, openBordaRound, pickWinner, presentationOrder } from '../borda.js';
import { initRun, loadRun, RefineError } from '../ledger.js';

let root: string;
let runDir: string;

const AB_WINS = [
  ['AB', 'A', 'B'],
  ['AB', 'B', 'A'],
  ['AB', 'A', 'B'],
];
const A_WINS = [
  ['A', 'AB', 'B'],
  ['A', 'B', 'AB'],
  ['A', 'AB', 'B'],
];
const B_WINS = [
  ['B', 'AB', 'A'],
  ['B', 'A', 'AB'],
  ['B', 'AB', 'A'],
];

// Opens the next round, then records the panel's rankings for it, as the two CLI steps do.
function playRound(ranks: string[][], seed?: number) {
  const opened = openBordaRound({ runDir, seed });
  return bordaRound({ runDir, round: opened.run, ranks });
}

function borda(): Array<Record<string, unknown>> {
  const path = join(runDir, 'borda.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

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
      ['AB', 'B', 'A'],
      ['A', 'AB', 'B'],
    ]);
    expect(sums).toEqual({ A: 7, AB: 7, B: 4 });
    expect(pickWinner(sums)).toBe('A');
  });

  it('refuses a ranking that is not a permutation of the three labels', () => {
    expect(() => bordaSums([['A', 'AB', 'B'], ['A', 'AB', 'B'], ['A', 'AB']])).toThrow(/exactly once/);
    expect(() => bordaSums([['A', 'AB', 'B'], ['A', 'AB', 'B'], ['A', 'AB', 'X']])).toThrow(/exactly once/);
  });
});

describe('panel size', () => {
  it('accepts a panel of 3 and a panel of 7 rankings', () => {
    expect(() => bordaSums(A_WINS)).not.toThrow();
    expect(() => bordaSums([...A_WINS, ...A_WINS, ['A', 'AB', 'B']])).not.toThrow();
  });

  it('refuses a panel of 1, 2, 4 or 0 rankings as invalid-ranking', () => {
    for (const panel of [[], [['A', 'AB', 'B']], [['A', 'AB', 'B'], ['A', 'B', 'AB']], [...A_WINS, ['A', 'AB', 'B']]]) {
      expect(() => bordaSums(panel)).toThrow(/3 rankings \(7 for the final comparison\)/);
    }
  });

  it('refuses a one-judge round in the run and writes no row for it', () => {
    openBordaRound({ runDir, seed: 1 });
    expect(() => bordaRound({ runDir, round: 1, ranks: [['A', 'AB', 'B']] })).toThrow(/invalid-ranking|3 rankings/);
    expect(borda()).toHaveLength(1);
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

describe('opening a round', () => {
  it('writes the order before any ranking and returns the same order the seed gives', () => {
    const opened = openBordaRound({ runDir, seed: 7 });
    expect(opened).toMatchObject({ phase: 'open', run: 1, seed: 7, order: presentationOrder(7) });
    expect(borda()).toEqual([expect.objectContaining({ phase: 'open', run: 1, seed: 7, order: presentationOrder(7) })]);
  });

  it('returns the open round when the command is repeated, and writes no second row', () => {
    const first = openBordaRound({ runDir, seed: 7 });
    const again = openBordaRound({ runDir, seed: 7 });
    const withoutSeed = openBordaRound({ runDir });
    expect(again).toEqual(first);
    expect(withoutSeed).toEqual(first);
    expect(borda()).toHaveLength(1);
  });

  it('refuses a seed that differs from the one of the open round', () => {
    openBordaRound({ runDir, seed: 7 });
    expect(() => openBordaRound({ runDir, seed: 8 })).toThrow(/already open with seed 7/);
  });
});

describe('recording a round', () => {
  it('refuses a ranking for a round that was never opened', () => {
    expect(() => bordaRound({ runDir, round: 1, ranks: A_WINS })).toThrow(RefineError);
    expect(() => bordaRound({ runDir, round: 1, ranks: A_WINS })).toThrow(/round 1 is not open/);
    expect(borda()).toHaveLength(0);
  });

  it('refuses a second ranking for the same round, so a repeated command never judges twice', () => {
    const opened = openBordaRound({ runDir, seed: 1 });
    bordaRound({ runDir, round: opened.run, ranks: A_WINS });
    expect(() => bordaRound({ runDir, round: opened.run, ranks: A_WINS })).toThrow(/round 1 is not open/);
    expect(borda()).toHaveLength(2);
  });

  it('refuses a round number that is not the open one', () => {
    openBordaRound({ runDir, seed: 1 });
    expect(() => bordaRound({ runDir, round: 2, ranks: A_WINS })).toThrow(/round 2 is not open/);
  });

  it('keeps the round open when the rankings are invalid, so a corrected reply can still be recorded', () => {
    openBordaRound({ runDir, seed: 1 });
    expect(() => bordaRound({ runDir, round: 1, ranks: [['A', 'AB']] })).toThrow(/invalid-ranking|3 rankings/);
    const judged = bordaRound({ runDir, round: 1, ranks: A_WINS });
    expect(judged.winner).toBe('A');
  });

  it('copies the order the panel saw into the judged row', () => {
    const opened = openBordaRound({ runDir, seed: 99 });
    const judged = bordaRound({ runDir, round: opened.run, ranks: B_WINS });
    expect(judged.order).toEqual(opened.order);
    expect(borda()[1]).toMatchObject({ phase: 'judged', run: 1, seed: 99, order: opened.order, winner: 'B' });
  });
});

describe('borda round log', () => {
  it('stops converging after two consecutive wins by A', () => {
    const first = playRound(A_WINS, 1);
    expect(first.winner).toBe('A');
    expect(first.converged).toBe(false);
    const second = playRound(A_WINS, 2);
    expect(second.converged).toBe(true);
    expect(loadRun(runDir).stop?.reason).toBe('borda-converged');
  });

  it('resets the streak when a round is won by B or AB', () => {
    expect(playRound(A_WINS, 1).streak).toBe(1);
    expect(playRound(B_WINS, 2).streak).toBe(0);
    const again = playRound(A_WINS, 3);
    expect(again.streak).toBe(1);
    expect(again.converged).toBe(false);
  });

  it('records borda-converged as the stop reason after two rounds won by A', () => {
    playRound(A_WINS, 1);
    expect(loadRun(runDir).stop).toBeUndefined();
    playRound(A_WINS, 2);
    expect(loadRun(runDir).stop?.reason).toBe('borda-converged');
  });

  it('records borda-ceiling as the stop reason at the 25th round, when no round converged', () => {
    for (let run = 1; run <= MAX_BORDA_RUNS; run += 1) playRound(AB_WINS, run);
    expect(MAX_BORDA_RUNS).toBe(25);
    expect(loadRun(runDir).stop?.reason).toBe('borda-ceiling');
  });

  it('refuses to open a round after the run is stopped at the ceiling', () => {
    for (let run = 1; run <= MAX_BORDA_RUNS; run += 1) playRound(AB_WINS, run);
    expect(() => openBordaRound({ runDir, seed: 3 })).toThrow(/borda-ceiling/);
    expect(borda()).toHaveLength(MAX_BORDA_RUNS * 2);
  });

  it('refuses a round past the run deadline and stops the run with time', () => {
    const late = new Date(Date.now() + 31 * 60_000);
    expect(() => openBordaRound({ runDir, seed: 1, now: late })).toThrow(/deadline/);
    expect(loadRun(runDir).stop?.reason).toBe('time');
  });

  it('refuses to judge an open round past the run deadline', () => {
    const opened = openBordaRound({ runDir, seed: 1 });
    const late = new Date(Date.now() + 31 * 60_000);
    expect(() => bordaRound({ runDir, round: opened.run, ranks: A_WINS, now: late })).toThrow(/deadline/);
    expect(loadRun(runDir).stop?.reason).toBe('time');
  });
});
