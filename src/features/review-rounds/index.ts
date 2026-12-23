/**
 * Review rounds for one pull request, behind OMC_REVIEW_ROUNDS=1. This file reads a saved review, numbers the round and
 * keeps the state; the rules are pure and live in floor.ts, approach.ts and docs-nav.ts.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  readStoredReview,
  type ReviewVerdict,
  type StoredFinding,
  type StoredReview,
} from '../../tools/review-findings-tools.js';
import { approachNote, approachRoundsSetting } from './approach.js';
import { classifyNavDiff, navGlobsSetting, type ReviewProfile } from './docs-nav.js';
import {
  decideFloor,
  partitionFindings,
  roundVerdict,
  type DeferredFinding,
  type FloorKind,
  type FloorOption,
  type ReviewFloor,
} from './floor.js';
import { readRoundsState, withRoundsLock, writeRoundsState, type RoundRecord, type RoundsState } from './state.js';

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
  /** Absent when no round was numbered: an update adds the profile to a recorded round. */
  floorKind?: FloorKind;
  /** True when a profile added to an already recorded review updated that round; no round is numbered then. */
  updated: boolean;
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
  return createHash('sha256').update(JSON.stringify({ headSha: review.headSha ?? null, findings })).digest('hex');
}

/**
 * A profile added to a recorded review updates that round when the round has no profile yet, or when the profile is docs-nav:
 * its verdict follows the profile, and no round is numbered. The round keeps its findings and its floor.
 */
function updateRoundProfile(previous: RoundsState, earlier: RoundRecord, profile: ReviewProfile, cwd: string): RecordResult {
  const verdict = roundVerdict(earlier.publish, earlier.deferred, profile);
  const rounds = previous.rounds.map((record) => (record === earlier ? { ...record, profile, verdict } : record));
  writeRoundsState({ ...previous, rounds }, cwd);
  return {
    round: earlier.round,
    floor: earlier.floor,
    updated: true,
    flatRounds: previous.flatRounds,
    fresh: earlier.fresh,
    publish: earlier.publish,
    deferred: earlier.deferred,
    verdict,
  };
}

/** Numbers the next round of the pull request, decides its floor, and records what it carried. */
export function recordRound(options: RecordOptions): RecordResult {
  const review = readStoredReview(options.artifactFile);
  if (review.headSha === undefined) {
    throw new Error(
      'this review has no headSha: call report_findings with headSha, the head commit SHA of the pull request, then save the review again',
    );
  }
  const fingerprint = reviewFingerprint(review);
  return withRoundsLock(options.pr, options.cwd, () => {
    const previous: RoundsState = readRoundsState(options.pr, options.cwd);
    const earlier = previous.rounds.find((record) => record.fingerprint === fingerprint);
    if (earlier !== undefined) {
      // The profile of a recorded review stays: a save without one keeps the recorded profile.
      const profile = review.profile ?? earlier.profile;
      // A recorded docs-nav round never becomes full, so its verdict never rises to APPROVE.
      const updates = earlier.profile === undefined || profile === 'docs-nav';
      // Nothing to add when the profile is the recorded one, or when neither review has one, or when the update is refused.
      if (profile === undefined || profile === earlier.profile || !updates) {
        throw new Error(`this review is already recorded as round ${earlier.round}`);
      }
      return updateRoundProfile(previous, earlier, profile, options.cwd);
    }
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
    const verdict = roundVerdict(publish, deferred, review.profile);
    const src0 = round === 1 ? options.srcLines : previous.src0;
    const note = approachNote({
      verdict,
      round,
      approachRounds: approachRoundsSetting(),
      src0,
      srcLines: options.srcLines,
      findings: publish.length + deferred.length,
    });
    const next: RoundsState = {
      schemaVersion: 1,
      pr: options.pr,
      round,
      seenKeys: [...new Set([...previous.seenKeys, ...keys])],
      rounds: [
        ...previous.rounds,
        {
          round,
          fresh,
          floor: decision.floor,
          fingerprint,
          ...(review.profile ? { profile: review.profile } : {}),
          verdict,
          publish,
          deferred,
        },
      ],
      flatRounds: decision.flatRounds,
      latched: decision.latched,
      ...(src0 === undefined ? {} : { src0 }),
    };
    writeRoundsState(next, options.cwd);
    return {
      round,
      floor: decision.floor,
      floorKind: decision.kind,
      updated: false,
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
