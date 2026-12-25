/**
 * Acceptance of one refinement round. The controller decides, not the model.
 *
 * Each judge's aggregate comes from scoreRubric. The conservative score of a round is the lower of the two judge
 * aggregates. A candidate is kept only when the conservative score rises above the incumbent, the guards pass, no
 * criterion falls below the minimum more than before, no blocker is added, and the two judges differ by at most 10
 * points. A tie, a rejection and an unchanged candidate are no progress. Two rounds of no progress stop the run.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { scoreRubric, type Rubric, type RubricResult } from '../../scripts/rubric-score.mjs';
import type { JudgeAssessment } from './judges.js';
import {
  appendRow,
  assertRubricUnchanged,
  clearRescore,
  isPairReserved,
  ITERATIONS_FILE,
  loadRun,
  loadRunRubric,
  readRows,
  RefineError,
  stopRun,
  type StopReason,
} from './ledger.js';

export const MAX_JUDGE_GAP = 10;

export interface ScoredJudge {
  aggregate: number;
  verdict: RubricResult['verdict'];
  failingCriteria: string[];
  unverifiedCriteria: string[];
  blockers: number;
}

export interface Incumbent {
  conservative: number;
  failing: number;
  blockers: number;
}

export type RoundVerdict = 'pass' | 'fail' | 'unverified' | 'incomplete';

export interface RoundDecision {
  kept: boolean;
  progress: boolean;
  reason: string;
  verdict: RoundVerdict;
  conservative: number;
  disagreement: number;
  failing: number;
  blockers: number;
}

export function baselineOf(judges: ScoredJudge[]): Incumbent {
  return {
    conservative: Math.min(...judges.map((judge) => judge.aggregate)),
    failing: Math.max(...judges.map((judge) => judge.failingCriteria.length)),
    blockers: judges.reduce((sum, judge) => sum + judge.blockers, 0),
  };
}

export function judgeRound(input: { incumbent: Incumbent; judges: ScoredJudge[]; guardsPassed: boolean }): RoundDecision {
  const { incumbent, judges, guardsPassed } = input;
  const aggregates = judges.map((judge) => judge.aggregate);
  const conservative = Math.min(...aggregates);
  const disagreement = Math.max(...aggregates) - conservative;
  const failing = Math.max(...judges.map((judge) => judge.failingCriteria.length));
  const blockers = judges.reduce((sum, judge) => sum + judge.blockers, 0);
  let verdict: RoundVerdict = 'fail';
  // A null criterion makes the round unverified even when a scored criterion fails.
  if (judges.some((judge) => judge.unverifiedCriteria.length > 0)) verdict = 'unverified';
  else if (judges.every((judge) => judge.verdict === 'pass')) verdict = 'pass';

  let reason: string;
  if (verdict === 'unverified') reason = 'unverified';
  else if (!guardsPassed) reason = 'guards';
  else if (disagreement > MAX_JUDGE_GAP) reason = 'disagreement';
  else if (failing > incumbent.failing) reason = 'criterion-minimum';
  else if (blockers > incumbent.blockers) reason = 'blockers';
  else if (conservative <= incumbent.conservative) reason = 'no-gain';
  else reason = 'kept';

  const kept = reason === 'kept';
  return { kept, progress: kept, reason, verdict, conservative, disagreement, failing, blockers };
}

/** Stop rule over candidate rounds in order: the round limit, or two consecutive rounds without progress. */
export function stopReason(rows: Array<{ progress: boolean }>, maxRounds: number): StopReason | undefined {
  if (rows.length >= maxRounds) return 'rounds';
  const last = rows.slice(-2);
  if (last.length === 2 && last.every((row) => !row.progress)) return 'stall';
  return undefined;
}

interface IterationRow {
  round: number;
  kind: 'original' | 'candidate' | 'best';
  pairId: string;
  sha256: string;
  rubricSha256: string;
  rubricVersion: number;
  verdict: RoundVerdict;
  kept: boolean;
  progress: boolean;
  reason: string;
  conservative: number | null;
  failing: number | null;
  blockers: number | null;
  disagreement: number | null;
  guardsPassed: boolean;
  targetMet: boolean;
  at: string;
}

// The incumbent is the last kept candidate or rescored best; the original is the incumbent only while no candidate has been kept. Rescoring the
// original after a correction therefore cannot change which copy is the incumbent.
function lastKept(rows: IterationRow[]): (Incumbent & { sha256: string }) | null {
  const kept = rows.filter((row) => row.kept && row.conservative !== null);
  const row = kept.filter((entry) => entry.kind !== 'original').at(-1) ?? kept.at(-1);
  if (!row) return null;
  return { conservative: row.conservative as number, failing: row.failing as number, blockers: row.blockers as number, sha256: row.sha256 };
}

function invalid(message: string): RefineError {
  return new RefineError('invalid-assessment', message);
}

function scoresFor(rubricCriteria: Array<{ name: string }>, criteria: Array<{ id: string; score: number | null }>): Array<number | null> {
  const byId = new Map<string, number | null>();
  for (const criterion of criteria) {
    if (byId.has(criterion.id)) throw invalid(`duplicate criterion ${criterion.id}`);
    byId.set(criterion.id, criterion.score);
  }
  const names = new Set(rubricCriteria.map((criterion) => criterion.name));
  for (const id of byId.keys()) if (!names.has(id)) throw invalid(`unknown criterion ${id}`);
  return rubricCriteria.map((criterion) => {
    if (!byId.has(criterion.name)) throw invalid(`missing criterion ${criterion.name}`);
    return byId.get(criterion.name) ?? null;
  });
}

export interface RecordOptions {
  runDir: string;
  /** 0 scores the original; 1 and up score a candidate. */
  round: number;
  /** Set to 'best' to rescore the kept candidate after a rubric correction. */
  kind?: 'candidate' | 'best';
  candidatePath: string;
  assessment: { pairId: string; sha256: string; judges: JudgeAssessment[] };
  guardsPassed: boolean;
  now?: Date;
}

/**
 * Scores one assessment against the frozen rubric and appends one row to iterations.jsonl. The row is the only
 * place a round counts. A round with an incomplete judge is recorded as incomplete and is no progress.
 */
export function recordAssessment(options: RecordOptions): IterationRow & { judges: unknown[] } {
  const { runDir, round, candidatePath, assessment, guardsPassed } = options;
  if (!Number.isInteger(round) || round < 0) throw new RefineError('invalid-input', 'round must be 0 or more');
  const now = options.now ?? new Date();
  const run = loadRun(runDir);
  if (run.stop) throw new RefineError(run.stop.reason, `run is stopped: ${run.stop.reason}`);
  // The scores are read against the rubric the run froze; a rubric edited by hand is refused, and only a correction changes it.
  assertRubricUnchanged(runDir, loadRunRubric(runDir));
  if (assessment.judges.length !== 2) throw new RefineError('judges', 'two judge responses are required');
  // A judge result must be an object before its provider is read: a null entry is an invalid assessment, not a TypeError.
  for (const judge of assessment.judges) {
    if (typeof judge?.ok !== 'boolean' || (judge.ok && (!Array.isArray(judge.criteria) || !Array.isArray(judge.blockers)))) {
      throw invalid('a judge result has no criteria or blockers');
    }
    if (judge.ok && judge.criteria.some((criterion) => typeof criterion !== 'object' || criterion === null)) {
      throw invalid('a criterion entry is not an object');
    }
  }
  // The pair must be the two providers the run pinned: a hand-made assessment from other providers would bypass the pair the run was set up with.
  const pinned = [...run.judges].sort().join(',');
  if (assessment.judges.map((judge) => judge.provider).sort().join(',') !== pinned) {
    throw new RefineError('judges', `the assessment must come from the run's judges: ${run.judges.join(', ')}`);
  }
  // Only a pair that beginPair reserved is scored, once: the call budget and the secret scan were paid for it.
  if (!isPairReserved(runDir, assessment.pairId)) throw new RefineError('invalid-assessment', `pair ${assessment.pairId} was not reserved`);

  const candidateSha = createHash('sha256').update(readFileSync(candidatePath)).digest('hex');
  if (candidateSha !== assessment.sha256) {
    throw new RefineError('sha256-mismatch', 'assessment sha256 does not match the candidate bytes');
  }

  const rows = readRows<IterationRow>(runDir, ITERATIONS_FILE);
  if (rows.some((row) => row.pairId === assessment.pairId)) throw new RefineError('duplicate-pair', `pair ${assessment.pairId} was already recorded`);
  const kind: IterationRow['kind'] = round === 0 ? 'original' : (options.kind ?? 'candidate');
  // A complete original is recorded once per rubric; an incomplete one (a judge timed out) is not, so the baseline can be scored again.
  if (kind === 'original' && rows.some((row) => row.kind === 'original' && row.verdict !== 'incomplete') && !run.rescoreRequired.includes('original')) {
    throw new RefineError('duplicate-round', 'the original is already scored under this rubric');
  }
  if (kind === 'original' && candidateSha !== run.originalSha256) {
    throw new RefineError('sha256-mismatch', 'the baseline must be the original file the run started from');
  }
  if (run.reviewOnly && kind !== 'original') throw new RefineError('review-only', 'this run is review-only: it scores the original and does not accept candidates');
  // The kept best is rescored only to replace its incumbent after a correction; otherwise a new pair could lower or raise the bar on noise.
  if (kind === 'best' && !run.rescoreRequired.includes('best')) {
    throw new RefineError('rescore-not-required', 'the kept best is rescored only after a rubric correction that requires it');
  }
  // A candidate is not scored while a correction waits for its rescore: the incumbent would be measured under the old rubric.
  if (kind === 'candidate' && run.rescoreRequired.length > 0) {
    throw new RefineError('rescore-required', `rescore first: ${run.rescoreRequired.join(', ')}`);
  }
  const incumbent = lastKept(rows);
  if (kind !== 'original' && !incumbent) throw new RefineError('no-baseline', 'score the original before any candidate');
  if (kind === 'best' && incumbent && incumbent.sha256 !== candidateSha) {
    throw new RefineError('best-mismatch', 'the bytes are not the kept candidate');
  }

  const rubric = loadRunRubric(runDir);
  const base = {
    round,
    kind,
    pairId: assessment.pairId,
    sha256: candidateSha,
    rubricSha256: run.rubricSha256,
    rubricVersion: run.rubricVersion,
    guardsPassed,
    at: now.toISOString(),
  };

  const incomplete = assessment.judges.some((judge) => !judge.ok);
  if (incomplete) {
    const row: IterationRow & { judges: unknown[] } = {
      ...base,
      verdict: 'incomplete',
      kept: false,
      progress: false,
      reason: 'incomplete',
      conservative: null,
      failing: null,
      blockers: null,
      disagreement: null,
      targetMet: false,
      judges: assessment.judges,
    };
    appendRow(runDir, ITERATIONS_FILE, row);
    // An incomplete candidate is a round too: the round limit and the no-progress rule apply to it as to any other.
    applyStopRules(runDir, run.maxRounds, now, false);
    return row;
  }

  const scored: ScoredJudge[] = assessment.judges.map((judge) => {
    if (!judge.ok) throw invalid('judge result without criteria');
    const scores = scoresFor(rubric.criteria, judge.criteria);
    const result = scoreRubricOrInvalid(rubric, scores);
    return { ...result, blockers: judge.blockers.length };
  });

  let decision: RoundDecision;
  if (kind === 'original' || kind === 'best') {
    // A baseline or a rescore of the kept candidate sets the incumbent under the current rubric; it is not a round.
    const baseline = baselineOf(scored);
    decision = {
      kept: true,
      progress: false,
      reason: kind === 'original' ? 'baseline' : 'rebaseline',
      verdict: scored.some((judge) => judge.unverifiedCriteria.length > 0) ? 'unverified' : scored.every((judge) => judge.verdict === 'pass') ? 'pass' : 'fail',
      conservative: baseline.conservative,
      disagreement: Math.max(...scored.map((judge) => judge.aggregate)) - baseline.conservative,
      failing: baseline.failing,
      blockers: baseline.blockers,
    };
  } else {
    const judged = judgeRound({ incumbent: incumbent as Incumbent, judges: scored, guardsPassed });
    // A candidate with the incumbent's bytes is no progress, whatever the judges give: the judges' noise is not a gain.
    decision = candidateSha === incumbent?.sha256 ? { ...judged, kept: false, progress: false, reason: 'unchanged' } : judged;
  }

  // The goal is met by a kept copy only: a rejected candidate with a high score does not stop the run as a success.
  const targetMet = decision.kept && decision.verdict === 'pass' && decision.conservative >= run.goal;
  const row: IterationRow & { judges: unknown[] } = {
    ...base,
    verdict: decision.verdict,
    kept: decision.kept,
    progress: decision.progress,
    reason: decision.reason,
    conservative: decision.conservative,
    failing: decision.failing,
    blockers: decision.blockers,
    disagreement: decision.disagreement,
    targetMet,
    judges: scored.map((judge, index) => ({ provider: assessment.judges[index]?.provider, ...judge })),
  };
  appendRow(runDir, ITERATIONS_FILE, row);

  if (kind === 'original' && run.rescoreRequired.includes('original')) clearRescore(runDir, 'original');
  if (kind === 'best' && run.rescoreRequired.includes('best')) clearRescore(runDir, 'best');

  applyStopRules(runDir, run.maxRounds, now, targetMet);
  return row;
}

// The stop rules after a row: a kept copy that meets the goal, else the round limit and the no-progress rule over the candidate rows.
function applyStopRules(runDir: string, maxRounds: number, now: Date, targetMet: boolean): void {
  if (targetMet) {
    stopRun(runDir, 'target_met', now);
    return;
  }
  const candidateRows = readRows<IterationRow>(runDir, ITERATIONS_FILE).filter((entry) => entry.kind === 'candidate');
  const reason = stopReason(candidateRows, maxRounds);
  if (reason) stopRun(runDir, reason, now);
}

function scoreRubricOrInvalid(rubric: Rubric, scores: Array<number | null>): RubricResult {
  try {
    return scoreRubric(rubric, scores);
  } catch (error) {
    throw invalid((error as Error).message);
  }
}
