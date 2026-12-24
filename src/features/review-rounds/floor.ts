/**
 * The severity floor of a review round: which findings are published now and which are deferred, and when the auto
 * floor turns critical. The idea of early floors follows qwen-code's review rounds (Apache-2.0); the rules are written for OMC.
 */
import {
  isBlockingFinding,
  reviewVerdict,
  type ReviewProfile,
  type ReviewVerdict,
  type StoredFinding,
} from '../../tools/review-findings-tools.js';

export type FloorOption = 'auto' | 'suggestion' | 'critical';
export type ReviewFloor = 'suggestion' | 'critical';
export type FloorKind = 'explicit' | 'auto' | 'auto-round-6' | 'auto-signaled';

/** From this round the auto floor is critical unless a volume signal engaged it earlier. */
export const AUTO_CRITICAL_ROUND = 6;
/** The volume signal compares each round with the previous one from this round on. */
export const VOLUME_SIGNAL_FROM_ROUND = 3;
/** Flat rounds in a row that engage the critical floor. */
export const FLAT_STREAK_TO_ENGAGE = 2;

/** The value of --severity-floor: auto, suggestion or critical. */
export function parseFloorOption(value: string): FloorOption {
  if (value === 'auto' || value === 'suggestion' || value === 'critical') return value;
  throw new Error(`--severity-floor: ${value} is not auto, suggestion or critical`);
}

export interface FloorInput {
  option: FloorOption;
  round: number;
  /** Findings of this round that no earlier round carried. */
  fresh: number;
  flatRounds: number;
  latched: boolean;
  previous?: { fresh: number; floor: ReviewFloor };
}

export interface FloorDecision {
  floor: ReviewFloor;
  kind: FloorKind;
  flatRounds: number;
  latched: boolean;
}

/**
 * The floor of a round. An explicit option always wins and turns the early floor off. The auto floor stays at suggestion
 * until the volume signal engages it (two flat rounds in a row, latched), or until round 6 without a signal.
 */
export function decideFloor(input: FloorInput): FloorDecision {
  if (input.option !== 'auto') return { floor: input.option, kind: 'explicit', flatRounds: input.flatRounds, latched: input.latched };
  if (input.latched) return { floor: 'critical', kind: 'auto-signaled', flatRounds: input.flatRounds, latched: true };
  if (input.round >= AUTO_CRITICAL_ROUND) return { floor: 'critical', kind: 'auto-round-6', flatRounds: input.flatRounds, latched: false };
  const previous = input.previous;
  // A round is flat when it has fresh findings, at least as many as the previous one, and both ran at the suggestion floor.
  // A round with no fresh finding is a clean round, not a flat volume, so two clean rounds do not engage the floor.
  const flat = input.round >= VOLUME_SIGNAL_FROM_ROUND && previous?.floor === 'suggestion' && input.fresh > 0 && input.fresh >= previous.fresh;
  const flatRounds = flat ? input.flatRounds + 1 : 0;
  if (flatRounds >= FLAT_STREAK_TO_ENGAGE) return { floor: 'critical', kind: 'auto-signaled', flatRounds, latched: true };
  return { floor: 'suggestion', kind: 'auto', flatRounds, latched: false };
}

export interface DeferredFinding extends StoredFinding {
  /** The axes the finding carries (direction, then baseline), shown next to the deferred finding. */
  tags: string[];
}

export interface Partition {
  publish: StoredFinding[];
  deferred: DeferredFinding[];
}

const isSevere = (finding: StoredFinding): boolean => finding.severity === 'CRITICAL' || finding.severity === 'HIGH';

/**
 * The verdict of a round, counted from what it publishes. A round that defers anything is never APPROVE: with nothing
 * published, or a clean publish, it is COMMENT. REQUEST CHANGES needs a published blocking finding.
 */
export function roundVerdict(
  publish: readonly StoredFinding[],
  deferred: readonly StoredFinding[],
  profile?: ReviewProfile,
): ReviewVerdict {
  const verdict = reviewVerdict(publish, profile);
  return verdict === 'APPROVE' && deferred.length > 0 ? 'COMMENT' : verdict;
}

/**
 * The critical floor publishes CRITICAL and HIGH findings and defers MEDIUM and LOW ones. A blocking finding that is
 * fails-closed and new-surface is deferred too. The suggestion floor publishes everything.
 */
export function partitionFindings(findings: readonly StoredFinding[], floor: ReviewFloor): Partition {
  if (floor === 'suggestion') return { publish: [...findings], deferred: [] };
  const publish: StoredFinding[] = [];
  const deferred: DeferredFinding[] = [];
  for (const finding of findings) {
    const axisDeferred = isBlockingFinding(finding) && finding.direction === 'fails-closed' && finding.baseline === 'new-surface';
    if (!isSevere(finding) || axisDeferred) {
      const tags: string[] = [];
      if (finding.direction !== undefined) tags.push(finding.direction);
      if (finding.baseline !== undefined) tags.push(finding.baseline);
      deferred.push({ ...finding, tags });
    } else {
      publish.push(finding);
    }
  }
  return { publish, deferred };
}
