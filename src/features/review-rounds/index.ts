/**
 * Review rounds for one pull request, behind OMC_REVIEW_ROUNDS=1. This file reads a saved review, numbers the round and
 * keeps the state; the rules are pure and live in floor.ts, approach.ts and docs-nav.ts.
 */
import { readStoredReview, type ReviewVerdict, type StoredFinding } from '../../tools/review-findings-tools.js';
import { decideFloor, partitionFindings, type DeferredFinding, type FloorKind, type FloorOption, type ReviewFloor } from './floor.js';
import { readRoundsState, withRoundsLock, writeRoundsState, type RoundsState } from './state.js';

export { readRoundsState, roundsStatePath } from './state.js';

export function roundsEnabled(): boolean {
  return process.env.OMC_REVIEW_ROUNDS === '1';
}

export interface RecordOptions {
  pr: number;
  /** A saved review: the file under .omc/reviews, read and checked before the round is numbered. */
  artifactFile: string;
  /** Changed source lines of this round, tests excluded. */
  srcLines: number;
  floor: FloorOption;
  cwd: string;
}

export interface RecordResult {
  round: number;
  floor: ReviewFloor;
  floorKind: FloorKind;
  flatRounds: number;
  /** Findings of this round that no earlier round carried. */
  fresh: number;
  publish: StoredFinding[];
  deferred: DeferredFinding[];
  /** The verdict of the saved review. It is copied, never changed here. */
  verdict: ReviewVerdict;
}

/** The key that tells a finding apart across rounds: its id, or its place and text when it has none. */
function findingKey(finding: StoredFinding): string {
  if (finding.id !== undefined) return `id:${finding.id}`;
  return `fp:${finding.severity}|${finding.file}|${finding.line ?? ''}|${finding.summary}`;
}

/** Numbers the next round of the pull request, decides its floor, and records what it carried. */
export function recordRound(options: RecordOptions): RecordResult {
  const review = readStoredReview(options.artifactFile);
  return withRoundsLock(options.pr, options.cwd, () => {
    const previous: RoundsState = readRoundsState(options.pr, options.cwd);
    const round = previous.round + 1;
    const keys = review.findings.map(findingKey);
    const seen = new Set(previous.seenKeys);
    const fresh = new Set(keys.filter((key) => !seen.has(key))).size;
    const decision = decideFloor({
      option: options.floor,
      round,
      fresh,
      flatRounds: previous.flatRounds,
      latched: previous.latched,
      previous: previous.rounds.at(-1),
    });
    const { publish, deferred } = partitionFindings(review.findings, decision.floor);
    const next: RoundsState = {
      schemaVersion: 1,
      pr: options.pr,
      round,
      seenKeys: [...new Set([...previous.seenKeys, ...keys])],
      rounds: [...previous.rounds, { round, fresh, floor: decision.floor }],
      flatRounds: decision.flatRounds,
      latched: decision.latched,
      ...(round === 1 ? { src0: options.srcLines } : previous.src0 === undefined ? {} : { src0: previous.src0 }),
    };
    writeRoundsState(next, options.cwd);
    return {
      round,
      floor: decision.floor,
      floorKind: decision.kind,
      flatRounds: decision.flatRounds,
      fresh,
      publish,
      deferred,
      verdict: review.verdict,
    };
  });
}
