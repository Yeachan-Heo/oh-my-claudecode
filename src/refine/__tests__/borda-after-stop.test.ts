import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bordaRound, openBordaRound } from '../borda.js';
import { initRun, loadRun, stopRun } from '../ledger.js';

const A_WINS = [
  ['A', 'AB', 'B'],
  ['A', 'B', 'AB'],
  ['A', 'AB', 'B'],
];
const SEVEN_RANKINGS = [...A_WINS, ...A_WINS, ['A', 'AB', 'B']];

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-borda-after-stop-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// A new run in the temporary directory, with its own candidate file.
function newRun(name: string): string {
  const candidate = join(root, `${name}.md`);
  writeFileSync(candidate, 'draft\n');
  return initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
}

// Opens the next round, then records the rankings for it, as the two CLI steps do.
function judgeRound(runDir: string, ranks: string[][]) {
  const opened = openBordaRound({ runDir });
  return bordaRound({ runDir, round: opened.run, ranks });
}

describe('borda rounds after a stop', () => {
  it('records a ranking after a stall, and after borda-converged only one final comparison of 7 rankings', () => {
    // A stall stops the run; the host still records a round, and the run keeps its first stop reason.
    const stalled = newRun('stalled');
    stopRun(stalled, 'stall');
    expect(judgeRound(stalled, A_WINS).winner).toBe('A');
    expect(loadRun(stalled).stop?.reason).toBe('stall');

    // Two rounds won by A converge the run. The final comparison is the one round after that: 7 rankings, once.
    const converged = newRun('converged');
    judgeRound(converged, A_WINS);
    judgeRound(converged, A_WINS);
    expect(loadRun(converged).stop?.reason).toBe('borda-converged');
    const final = openBordaRound({ runDir: converged });
    expect(() => bordaRound({ runDir: converged, round: final.run, ranks: A_WINS })).toThrow(/7 rankings/);
    expect(bordaRound({ runDir: converged, round: final.run, ranks: SEVEN_RANKINGS })).toMatchObject({ phase: 'judged', run: final.run });
    expect(loadRun(converged).stop?.reason).toBe('borda-converged');
    expect(() => openBordaRound({ runDir: converged })).toThrow(/final comparison is already recorded/);

    // A run stopped by the user takes no more rankings.
    const stopped = newRun('stopped');
    stopRun(stopped, 'stopped');
    expect(() => openBordaRound({ runDir: stopped })).toThrow(/run is stopped: stopped/);
  });
});
