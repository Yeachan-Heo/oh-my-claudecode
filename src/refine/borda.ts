/**
 * Borda strategy for a panel that picks between the incumbent (A), the synthesis (AB) and the challenger (B).
 * Points, the incumbent tie rule, convergence and pass limits follow the autoreason methodology notes in hermes-agent
 * (MIT): optional-skills/research/research-paper-writing/references/autoreason-methodology.md.
 * Each ranking gives 3 points to its first label, 2 to the second and 1 to the third. The highest sum wins; a tie
 * that includes A goes to A (the incumbent), and any other tie goes to AB. The presentation order of the labels to
 * the panel comes from a seed that is written to borda.jsonl, so the run can be replayed. The run converges when A
 * wins two rounds in a row, and it stops at 25 rounds.
 */

import { randomInt } from 'node:crypto';
import { BORDA_FILE, appendRow, loadRun, readRows, RefineError, stopRun } from './ledger.js';

export const BORDA_LABELS = ['A', 'AB', 'B'] as const;
export type BordaLabel = (typeof BORDA_LABELS)[number];
export const MAX_BORDA_RUNS = 25;
export const CONVERGE_AFTER = 2;

export type BordaSums = Record<BordaLabel, number>;

export function bordaSums(rankings: string[][]): BordaSums {
  // An empty panel (a broken run of the judges) is not a ranking: without this it would give 0/0/0, and A would win it.
  if (rankings.length === 0) throw new RefineError('invalid-ranking', 'the panel gave no ranking');
  const sums: BordaSums = { A: 0, AB: 0, B: 0 };
  const expected = [...BORDA_LABELS].sort();
  for (const ranking of rankings) {
    // Compared element by element: a joined string would accept one element that holds all three labels, such as 'A,AB,B'.
    const sorted = [...ranking].sort();
    if (sorted.length !== expected.length || sorted.some((label, index) => label !== expected[index])) {
      throw new RefineError('invalid-ranking', 'a ranking must list A, AB and B exactly once');
    }
    ranking.forEach((label, index) => {
      sums[label as BordaLabel] += 3 - index;
    });
  }
  return sums;
}

export function pickWinner(sums: BordaSums): BordaLabel {
  const top = Math.max(sums.A, sums.AB, sums.B);
  if (sums.A === top) return 'A';
  if (sums.AB === top) return 'AB';
  return 'B';
}

// Fisher-Yates over a small deterministic generator (mulberry32), so the same seed gives the same order.
export function presentationOrder(seed: number): BordaLabel[] {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const order = [...BORDA_LABELS];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [order[i], order[j]] = [order[j] as BordaLabel, order[i] as BordaLabel];
  }
  return order;
}

interface BordaRow {
  run: number;
  seed: number;
  order: BordaLabel[];
  sums: BordaSums;
  winner: BordaLabel;
  streak: number;
  converged: boolean;
  at: string;
}

export function bordaRound(input: { runDir: string; ranks: string[][]; seed?: number; now?: Date }): BordaRow {
  const { runDir } = input;
  const run = loadRun(runDir);
  if (run.stop) throw new RefineError(run.stop.reason, `run is stopped: ${run.stop.reason}`);
  const rows = readRows<BordaRow>(runDir, BORDA_FILE);
  if (rows.length >= MAX_BORDA_RUNS) throw new RefineError('borda-ceiling', `borda-ceiling: ${MAX_BORDA_RUNS} runs are the maximum`);

  const sums = bordaSums(input.ranks);
  const winner = pickWinner(sums);
  const previous = rows[rows.length - 1];
  const streak = winner === 'A' ? (previous?.streak ?? 0) + 1 : 0;
  const seed = input.seed ?? randomInt(0, 2 ** 31);
  const now = input.now ?? new Date();
  const row: BordaRow = {
    run: rows.length + 1,
    seed,
    order: presentationOrder(seed),
    sums,
    winner,
    streak,
    converged: streak >= CONVERGE_AFTER,
    at: now.toISOString(),
  };
  appendRow(runDir, BORDA_FILE, row);
  if (row.converged) stopRun(runDir, 'borda-converged', now);
  else if (row.run >= MAX_BORDA_RUNS) stopRun(runDir, 'borda-ceiling', now);
  return row;
}
