/**
 * watch-pr feature barrel: pure PR-readiness classification.
 *
 * Mechanism credit: gate ordering, mergeability-unknown wait, and the
 * no-checks confirmation window derive from pstack's watch-pr design
 * (see docs/CREDITS.md).
 */
export {
  decideWatchVerdict,
  NO_CHECKS_FIRST_SIGHTING_REASON,
  type WatchCheckRun,
  type WatchCheckState,
  type WatchMergeability,
  type WatchMergeStateStatus,
  type WatchOptions,
  type WatchPrFacts,
  type WatchReviewDecision,
  type WatchVerdict,
  type WatchVerdictKind,
} from './policy.js';
export {
  parseWatchObservation,
  resolveWatchChecks,
  type WatchChecks,
  type WatchIdentity,
  type WatchNonEmpty,
  type WatchObservation,
  type WatchQueryFailure,
  type WatchSnapshot,
} from './snapshots.js';
export {
  createWatchRun,
  runWatchStep,
  WatchQueryError,
  type WatchReadDependencies,
  type WatchRunOptions,
  type WatchRunState,
  type WatchRunStep,
} from './runner.js';
export {
  captureGithubObservation,
  createGhProcessExecutor,
  createGhWatchReader,
  type CaptureOptions,
  type GhCommandResult,
  type GhExecutor,
  type GhProcessLimits,
  type GhTarget,
  type GhWatchReader,
  type GhWatchReaderOptions,
} from './github-reader.js';
export {
  observeWatchStatus,
  queryBackoffSeconds,
  selectWatchStackVerdict,
  type WatchBlockerTier,
  type WatchContribution,
  type WatchExitCode,
  type WatchStackVerdict,
  type WatchStatus,
} from './stack-policy.js';
