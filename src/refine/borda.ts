/**
 * Borda strategy for a panel that picks between the incumbent (A), the synthesis (AB) and the challenger (B).
 * Points, the incumbent tie rule, convergence and pass limits follow the autoreason methodology notes in hermes-agent
 * (MIT): optional-skills/research/research-paper-writing/references/autoreason-methodology.md.
 * Each ranking gives 3 points to its first label, 2 to the second and 1 to the third. The highest sum wins; a tie
 * that includes A goes to A (the incumbent), and any other tie goes to AB. A panel is 3 rankings, or 7 for the final
 * comparison. The run converges when A wins two rounds in a row, and it stops at 25 rounds. A stopped run still takes
 * rankings after target_met, rounds, stall or borda-converged; after borda-converged only one final comparison of 7 rankings.
 *
 * A round has two steps. openBordaRound draws the presentation order from a seed and writes it to borda.jsonl before
 * the panel judges, so the order the panel saw is on record. bordaRound records the rankings for that open round by its
 * number. A round is judged once; opening while a round is open returns that round, so a repeated command never makes a new one.
 */

import { randomInt } from 'node:crypto';
import { BORDA_FILE, appendRow, loadRun, readRows, RefineError, stopRun, type RunRecord, type StopReason } from './ledger.js';

export const BORDA_LABELS = ['A', 'AB', 'B'] as const;
export type BordaLabel = (typeof BORDA_LABELS)[number];
export const MAX_BORDA_RUNS = 25;
export const CONVERGE_AFTER = 2;
// Stops after which rankings are still read: the loop is over, but the host may record a round or the final comparison.
const RANKABLE_AFTER_STOP: ReadonlySet<StopReason> = new Set<StopReason>(['target_met', 'rounds', 'stall', 'borda-converged']);

export type BordaSums = Record<BordaLabel, number>;

export function bordaSums(rankings: string[][]): BordaSums {
  // The panel is 3 judges in the loop and 7 in the final comparison. An empty or other-sized panel is not a result:
  // without this check a broken run of the judges would give 0/0/0, or one judge could decide a round alone.
  if (rankings.length !== 3 && rankings.length !== 7) {
    throw new RefineError('invalid-ranking', `the panel must give 3 rankings (7 for the final comparison), got ${rankings.length}`);
  }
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

export interface BordaOpened {
  phase: 'open';
  run: number;
  seed: number;
  order: BordaLabel[];
  at: string;
}

export interface BordaJudged {
  phase: 'judged';
  run: number;
  seed: number;
  order: BordaLabel[];
  sums: BordaSums;
  winner: BordaLabel;
  streak: number;
  converged: boolean;
  at: string;
}

type BordaRow = BordaOpened | BordaJudged;

// A round opens only after the previous one is judged, so the open round, when there is one, is the last row.
function openRound(rows: BordaRow[]): BordaOpened | undefined {
  const last = rows.at(-1);
  return last?.phase === 'open' ? last : undefined;
}

function assertRunAccepts(runDir: string, now: Date): RunRecord {
  const run = loadRun(runDir);
  if (run.stop && !RANKABLE_AFTER_STOP.has(run.stop.reason)) throw new RefineError(run.stop.reason, `run is stopped: ${run.stop.reason}`);
  if (now.getTime() > Date.parse(run.deadline)) {
    stopRun(runDir, 'time', now);
    throw new RefineError('time', 'run passed its deadline');
  }
  return run;
}

// The index of the judged row that converged the run, or -1 unless the run is stopped with borda-converged. That stop is set by
// the first converged row, so the rows after this index are the only ones a final comparison may follow.
function convergedIndex(run: RunRecord, rows: BordaRow[]): number {
  if (run.stop?.reason !== 'borda-converged') return -1;
  return rows.findIndex((row) => row.phase === 'judged' && row.converged);
}

/**
 * Draws the presentation order of the next round and writes it to borda.jsonl before the panel is asked. Repeating the
 * call while a round is open returns that round unchanged; a seed that differs from the open round's is refused.
 */
export function openBordaRound(input: { runDir: string; seed?: number; now?: Date }): BordaOpened {
  const { runDir } = input;
  const now = input.now ?? new Date();
  const run = assertRunAccepts(runDir, now);
  const rows = readRows<BordaRow>(runDir, BORDA_FILE);
  const open = openRound(rows);
  if (open) {
    if (input.seed !== undefined && input.seed !== open.seed) {
      throw new RefineError('invalid-input', `round ${open.run} is already open with seed ${open.seed}`);
    }
    return open;
  }
  const opened = rows.filter((row) => row.phase === 'open').length;
  if (run.stop?.reason === 'borda-converged') {
    // The final comparison is the one round after convergence; the run ceiling does not apply to it.
    const converged = convergedIndex(run, rows);
    if (converged < 0 || rows.length - 1 > converged) {
      throw new RefineError('borda-converged', 'run is stopped: borda-converged; its final comparison is already recorded');
    }
  } else if (opened >= MAX_BORDA_RUNS) {
    throw new RefineError('borda-ceiling', `borda-ceiling: ${MAX_BORDA_RUNS} runs are the maximum`);
  }
  const seed = input.seed ?? randomInt(0, 2 ** 31);
  const row: BordaOpened = { phase: 'open', run: opened + 1, seed, order: presentationOrder(seed), at: now.toISOString() };
  appendRow(runDir, BORDA_FILE, row);
  return row;
}

/**
 * Records the panel's rankings for the open round with this number. A round that is not open (never opened, or already
 * judged) is refused, and so is a ranking that is not valid: the round stays open for a corrected reply.
 */
export function bordaRound(input: { runDir: string; round: number; ranks: string[][]; now?: Date }): BordaJudged {
  const { runDir, round } = input;
  const now = input.now ?? new Date();
  const run = assertRunAccepts(runDir, now);
  const rows = readRows<BordaRow>(runDir, BORDA_FILE);
  const open = openRound(rows);
  if (!open || open.run !== round) throw new RefineError('round-not-open', `round ${round} is not open for judging`);

  const sums = bordaSums(input.ranks);
  if (run.stop?.reason === 'borda-converged' && input.ranks.length !== 7) {
    throw new RefineError('invalid-ranking', 'the final comparison after borda-converged takes 7 rankings');
  }
  const winner = pickWinner(sums);
  const previous = rows.filter((row): row is BordaJudged => row.phase === 'judged').at(-1);
  const streak = winner === 'A' ? (previous?.streak ?? 0) + 1 : 0;
  const row: BordaJudged = {
    phase: 'judged',
    run: round,
    seed: open.seed,
    order: open.order,
    sums,
    winner,
    streak,
    converged: streak >= CONVERGE_AFTER,
    at: now.toISOString(),
  };
  appendRow(runDir, BORDA_FILE, row);
  // A run that is already stopped keeps the reason it was stopped with.
  if (!run.stop) {
    if (row.converged) stopRun(runDir, 'borda-converged', now);
    else if (round >= MAX_BORDA_RUNS) stopRun(runDir, 'borda-ceiling', now);
  }
  return row;
}
