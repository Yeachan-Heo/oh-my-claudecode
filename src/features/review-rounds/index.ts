/**
 * Review rounds for one pull request, behind OMC_REVIEW_ROUNDS=1. This file reads a saved review, numbers the round and
 * keeps the state; the rules are pure and live in floor.ts, approach.ts and docs-nav.ts.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  readStoredReview,
  reviewVerdict,
  type ReviewVerdict,
  type StoredFinding,
  type StoredReview,
} from '../../tools/review-findings-tools.js';
import { approachNote, approachRoundsSetting } from './approach.js';
import { classifyNavDiff, navGlobsSetting, type ReviewProfile } from './docs-nav.js';
import { decideFloor, partitionFindings, type DeferredFinding, type FloorKind, type FloorOption, type ReviewFloor } from './floor.js';
import { readRoundsState, withRoundsLock, writeRoundsState, type RoundsState } from './state.js';

export { readRoundsState, roundsStatePath } from './state.js';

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
  /** The advisory paragraph of the approach signal. It is not a finding and does not change the verdict. */
  approachNote?: string;
  /** The verdict of this round, counted from publish alone. The saved review keeps its own verdict. */
  verdict: ReviewVerdict;
}

/**
 * The key that tells a finding apart across rounds. An id is only unique inside one review, so it is kept together with the
 * severity, the file and a digest of the summary; a finding without an id is keyed by its place and text.
 */
function findingKey(finding: StoredFinding): string {
  if (finding.id === undefined) return `fp:${finding.severity}|${finding.file}|${finding.line ?? ''}|${finding.summary}`;
  const digest = createHash('sha256').update(finding.summary).digest('hex').slice(0, 16);
  return `id:${finding.id}|${finding.severity}|${finding.file}|${digest}`;
}

/**
 * The identity of a saved review for the rounds: the head it covers and its findings. The fields that change after the review
 * is saved (updatedAt, reportPath) and the outcomes of a call after fixes are left out. Saving the same review again keeps its
 * fingerprint; a review of a new head, or with other findings, has a new one.
 */
export function reviewFingerprint(review: StoredReview): string {
  const findings = review.findings.map((finding) => ({ ...finding, outcome: undefined, outcomeNote: undefined }));
  return createHash('sha256').update(JSON.stringify({ head: review.head ?? null, findings })).digest('hex');
}

/** Numbers the next round of the pull request, decides its floor, and records what it carried. */
export function recordRound(options: RecordOptions): RecordResult {
  const review = readStoredReview(options.artifactFile);
  const fingerprint = reviewFingerprint(review);
  return withRoundsLock(options.pr, options.cwd, () => {
    const previous: RoundsState = readRoundsState(options.pr, options.cwd);
    const earlier = previous.rounds.find((record) => record.fingerprint === fingerprint);
    if (earlier !== undefined) throw new Error(`this review is already recorded as round ${earlier.round}`);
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
    const verdict = reviewVerdict(publish, review.profile);
    const src0 = round === 1 ? options.srcLines : previous.src0;
    const note = approachNote({
      verdict: review.verdict,
      round,
      approachRounds: approachRoundsSetting(),
      src0,
      srcLines: options.srcLines,
      findings: review.findings.length,
    });
    const next: RoundsState = {
      schemaVersion: 1,
      pr: options.pr,
      round,
      seenKeys: [...new Set([...previous.seenKeys, ...keys])],
      rounds: [...previous.rounds, { round, fresh, floor: decision.floor, fingerprint, verdict, publish, deferred }],
      flatRounds: decision.flatRounds,
      latched: decision.latched,
      ...(src0 === undefined ? {} : { src0 }),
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
      ...(note === undefined ? {} : { approachNote: note }),
      verdict,
    };
  });
}

/** The profile of a saved git diff of the repository at cwd: docs-nav or full. */
export function classifyDiffFile(diffFile: string, cwd: string): ReviewProfile {
  return classifyNavDiff(readFileSync(diffFile, 'utf8'), { cwd, globs: navGlobsSetting() });
}
