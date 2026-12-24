import {
  parseWatchObservation,
  parseWatchSnapshots,
  sameWatchIdentity,
  type WatchIdentity,
  type WatchNonEmpty,
  type WatchObservation,
  type WatchQueryFailure,
} from './snapshots.js';
import { observeWatchStatus, queryBackoffSeconds, type WatchStatus } from './stack-policy.js';

export class WatchQueryError extends Error {
  constructor(readonly failure: WatchQueryFailure) {
    super(failure.detail);
    this.name = 'WatchQueryError';
  }
}

export interface WatchRunOptions {
  readonly intervalSeconds: number;
  readonly timeoutSeconds: number;
  readonly maxAttempts: number;
  readonly maxQueryFailures: number;
}
export interface WatchRunState {
  readonly targets: WatchNonEmpty<WatchIdentity>;
  readonly mode: WatchObservation['mode'];
  readonly options: WatchRunOptions;
  readonly deadlineMs: number;
  readonly nextObservationAtMs: number;
  readonly attempts: number;
  readonly sequence: number;
  readonly consecutiveFailures: number;
  readonly noChecksSince: readonly { readonly identity: WatchIdentity; readonly observedAt: string }[];
  readonly finished: boolean;
}
export type WatchRunStep =
  | { readonly kind: 'not-due' | 'finished'; readonly state: WatchRunState }
  | { readonly kind: 'observation'; readonly state: WatchRunState; readonly status: WatchStatus; readonly done: boolean }
  | { readonly kind: 'retry'; readonly state: WatchRunState; readonly failure: WatchQueryFailure; readonly retryInSeconds: number }
  | { readonly kind: 'blocked'; readonly state: WatchRunState; readonly failure: WatchQueryFailure; readonly exitCode: 7 }
  | { readonly kind: 'timeout'; readonly state: WatchRunState; readonly reason: 'deadline' | 'attempt-limit'; readonly exitCode: 5 };

export function createWatchRun(
  targets: WatchNonEmpty<WatchIdentity>,
  mode: WatchObservation['mode'],
  nowMs: number,
  options: WatchRunOptions,
): WatchRunState {
  if (!Number.isFinite(nowMs) || !Number.isFinite(options.intervalSeconds) || options.intervalSeconds <= 0 ||
    !Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0 ||
    !Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1 ||
    !Number.isSafeInteger(options.maxQueryFailures) || options.maxQueryFailures < 1)
    throw new RangeError('watch run requires a valid clock, positive interval/deadline, and positive integer attempt/failure limits');
  // Reuse the observation boundary to validate the initial pinned target list.
  const initial = parseWatchObservation({
    schemaVersion: 1, sequence: 1, observedAt: new Date(nowMs).toISOString(), mode, targets,
    snapshots: targets.map((identity) => ({ state: 'closed', identity, mergedAt: null })),
  });
  return {
    targets: initial.targets, mode, options: { ...options }, deadlineMs: nowMs + options.timeoutSeconds * 1000,
    nextObservationAtMs: nowMs, attempts: 0, sequence: 0, consecutiveFailures: 0, noChecksSince: [], finished: false,
  };
}

export interface WatchReadDependencies {
  /** Must return one complete, ordered observation. The host owns query cancellation. */
  readonly reader: (targets: WatchNonEmpty<WatchIdentity>) => Promise<unknown>;
  readonly now: () => number;
}

/** One externally triggered read, never a poll loop. The host owns the next invocation. */
export async function runWatchStep(state: WatchRunState, dependencies: WatchReadDependencies): Promise<WatchRunStep> {
  if (state.finished) return { kind: 'finished', state };
  const nowMs = dependencies.now();
  const timeout = (reason: 'deadline' | 'attempt-limit', current = state): WatchRunStep =>
    ({ kind: 'timeout', state: { ...current, finished: true }, reason, exitCode: 5 });
  if (nowMs >= state.deadlineMs) return timeout('deadline');
  if (state.attempts >= state.options.maxAttempts) return timeout('attempt-limit');
  if (nowMs < state.nextObservationAtMs) return { kind: 'not-due', state };
  const attempted = { ...state, attempts: state.attempts + 1 };
  const blocked = (failure: WatchQueryFailure, current = attempted): WatchRunStep =>
    ({ kind: 'blocked', state: { ...current, finished: true }, failure, exitCode: 7 });
  try {
    const raw = await dependencies.reader(state.targets);
    const observedMs = dependencies.now();
    if (observedMs >= state.deadlineMs) return timeout('deadline', attempted);
    const snapshots = parseWatchSnapshots(raw);
    if (snapshots.length !== state.targets.length || snapshots.some((row, index) => {
      const target = state.targets[index];
      // Head changes are legitimate observations. Repository, PR and branch changes are not.
      return !target || !sameWatchIdentity({ ...row.identity, headSha: target.headSha }, target);
    })) return blocked({ kind: 'invalid-context', retryable: false, detail: 'reader returned a different repository, PR, base, or head branch, or an incomplete observation' });
    const observedAt = new Date(observedMs).toISOString();
    const noChecksSince: WatchRunState['noChecksSince'][number][] = [];
    const resetSnapshots = snapshots.map((row) => {
      if (row.state !== 'open' || row.checks.kind === 'unavailable' ||
        (row.checks.kind === 'available' && !row.checks.checks.every((check) => check.state === 'skipping'))) return row;
      const firstSeen = state.noChecksSince.find((seen) => sameWatchIdentity(seen.identity, row.identity)) ?? { identity: row.identity, observedAt };
      noChecksSince.push(firstSeen);
      return { ...row, checks: { ...row.checks, firstSeen } };
    });
    const observation = parseWatchObservation({
      schemaVersion: 1, sequence: state.sequence + 1, observedAt, mode: state.mode,
      targets: resetSnapshots.map((row) => row.identity), snapshots: resetSnapshots,
    });
    const status = observeWatchStatus(observation);
    if (status.verdict.kind === 'blocked' && status.verdict.failure) throw new WatchQueryError(status.verdict.failure);
    const done = status.verdict.kind !== 'waiting';
    return {
      kind: 'observation', done, status,
      state: {
        ...attempted, targets: observation.targets, sequence: observation.sequence, consecutiveFailures: 0, noChecksSince,
        nextObservationAtMs: Math.min(observedMs + state.options.intervalSeconds * 1000, state.deadlineMs), finished: done,
      },
    };
  } catch (error) {
    const observedMs = dependencies.now();
    if (observedMs >= state.deadlineMs) return timeout('deadline', attempted);
    const failure: WatchQueryFailure = error instanceof WatchQueryError ? error.failure : {
      kind: 'invalid-context', retryable: false,
      detail: (error instanceof Error ? error.message : String(error)).slice(0, 4096) || 'invalid reader observation',
    };
    const consecutiveFailures = state.consecutiveFailures + 1;
    // An unreadable observation cannot continue a no-checks confirmation window.
    const failed = { ...attempted, consecutiveFailures, noChecksSince: [] };
    if (!failure.retryable || consecutiveFailures >= state.options.maxQueryFailures) return blocked(failure, failed);
    const retryInSeconds = Math.min(queryBackoffSeconds(state.options.intervalSeconds, consecutiveFailures), (state.deadlineMs - observedMs) / 1000);
    return { kind: 'retry', failure, retryInSeconds, state: { ...failed, nextObservationAtMs: observedMs + retryInSeconds * 1000 } };
  }
}
