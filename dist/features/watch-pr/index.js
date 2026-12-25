/**
 * watch-pr feature barrel: pure PR-readiness classification.
 *
 * Mechanism credit: gate ordering, mergeability-unknown wait, and the
 * no-checks confirmation window derive from pstack's watch-pr design
 * (see docs/CREDITS.md).
 */
export { decideWatchVerdict, NO_CHECKS_FIRST_SIGHTING_REASON, } from './policy.js';
export { parseWatchObservation, resolveWatchChecks, } from './snapshots.js';
export { createWatchRun, runWatchStep, WatchQueryError, } from './runner.js';
export { captureGithubObservation, createGhProcessExecutor, createGhWatchReader, } from './github-reader.js';
export { observeWatchStatus, queryBackoffSeconds, selectWatchStackVerdict, } from './stack-policy.js';
