/**
 * PR watch transitions: a pure function from the memory of one PR and a fresh facts read to the events it produces.
 * Reads and writes live in gh.ts and daemon.ts; the failing-check verdict is decideWatchVerdict (watch-pr/policy.ts).
 */

import {
  decideWatchVerdict,
  type WatchCheckRun,
  type WatchMergeability,
  type WatchMergeStateStatus,
  type WatchPrFacts,
  type WatchReviewDecision,
} from '../watch-pr/policy.js';

/** One check as `gh pr checks --json name,bucket` reports it. */
export interface PrCheck {
  readonly name: string;
  readonly bucket: string;
}

/** One read of a PR: `gh pr view --json ...` fields plus the checks. Enum values are GitHub's (uppercase). */
export interface PrFacts {
  readonly state: string;
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly mergeStateStatus: string;
  readonly reviewDecision: string;
  readonly headRefOid: string;
  readonly checks: readonly PrCheck[];
}

/** What the watch remembers between reads of one PR. */
export interface PrWatchMemory {
  lastHead?: string;
  lastState?: string;
  conflicting?: boolean;
  ciFiredHead?: string;
}

export type PrWatchEventKind = 'ci_failure' | 'merge_conflict' | 'head_change' | 'state_change' | 'comments';

/** A change for the session. `summary` is the text the session reads; `key` identifies the event. */
export interface PrWatchEvent {
  readonly kind: PrWatchEventKind;
  readonly key: string;
  readonly summary: string;
}

export interface TransitionOptions {
  readonly nowMs: number;
  /** HEAD of the bound clone: a head the session pushed itself is not reported as a change. */
  readonly localHead?: string;
}

/** `memory` holds only the fields of PrWatchMemory: the caller copies them onto the record and nothing else. */
export interface TransitionResult {
  readonly events: PrWatchEvent[];
  readonly memory: PrWatchMemory;
}

/** The four fields the watch keeps between reads. Nothing else of the record is copied back onto it. */
function remembered(memory: PrWatchMemory): PrWatchMemory {
  return { lastHead: memory.lastHead, lastState: memory.lastState, conflicting: memory.conflicting, ciFiredHead: memory.ciFiredHead };
}

const short = (sha: string): string => sha.slice(0, 7);

function checkState(bucket: string): WatchCheckRun['state'] {
  const lower = bucket.toLowerCase();
  if (lower === 'pass' || lower === 'fail' || lower === 'skipping' || lower === 'cancel') return lower;
  return 'pending';
}

function reviewState(decision: string): WatchReviewDecision {
  const lower = decision.toLowerCase();
  return lower === 'approved' || lower === 'changes_requested' ? lower : 'none';
}

function toWatchFacts(number: number, facts: PrFacts): WatchPrFacts {
  return {
    number,
    headSha: facts.headRefOid,
    state: facts.state.toLowerCase() as WatchPrFacts['state'],
    isDraft: facts.isDraft,
    checks: facts.checks.map((check) => ({ name: check.name, state: checkState(check.bucket) })),
    reviewDecision: reviewState(facts.reviewDecision),
    mergeable: (facts.mergeable.toLowerCase() || 'unknown') as WatchMergeability,
    mergeStateStatus: (facts.mergeStateStatus.toLowerCase() || 'unknown') as WatchMergeStateStatus,
  };
}

/**
 * Compare one read with the memory. Events, in order: head_change, merge_conflict (rising edge only),
 * ci_failure (once per head), state_change (once per state). A PR that is no longer open reports only its state.
 */
export function transitionPr(number: number, memory: PrWatchMemory, facts: PrFacts, options: TransitionOptions): TransitionResult {
  const state = facts.state.toUpperCase();
  const ref = `PR #${number}`;
  const events: PrWatchEvent[] = [];

  if (state !== 'OPEN') {
    if (memory.lastState !== state) {
      events.push({ kind: 'state_change', key: `state_change:${state}`, summary: `${ref} state_change: now ${state}` });
    }
    return { events, memory: { ...remembered(memory), lastState: state } };
  }

  const head = facts.headRefOid;
  if (memory.lastHead !== undefined && head !== memory.lastHead && head !== options.localHead) {
    events.push({ kind: 'head_change', key: `head_change:${head}`, summary: `${ref} head_change: ${short(memory.lastHead)} -> ${short(head)}` });
  }

  // UNKNOWN is GitHub still computing mergeability (common right after a push): it says nothing, so the memory stays.
  const mergeable = facts.mergeable.toUpperCase();
  const unknown = mergeable === '' || mergeable === 'UNKNOWN';
  const conflicting = facts.mergeStateStatus.toUpperCase() === 'DIRTY' || mergeable === 'CONFLICTING' || (unknown && memory.conflicting === true);
  if (conflicting && !memory.conflicting) {
    events.push({
      kind: 'merge_conflict',
      key: `merge_conflict:${head}`,
      summary: `${ref} merge_conflict on ${short(head)}: the branch owner decides the resolution`,
    });
  }

  const next: PrWatchMemory = { ...remembered(memory), lastState: state, lastHead: head, conflicting };
  const failing = facts.checks.some((check) => checkState(check.bucket) === 'fail');
  if (failing && memory.ciFiredHead !== head) {
    const verdict = decideWatchVerdict(toWatchFacts(number, facts), { nowMs: options.nowMs });
    events.push({ kind: 'ci_failure', key: `ci_failure:${head}`, summary: `${ref} ci_failure on ${short(head)}: ${verdict.reasons.join('; ')}` });
    next.ciFiredHead = head;
  }

  return { events, memory: next };
}
