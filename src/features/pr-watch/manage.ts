/** Adding and removing watches by PR URL or number; the CLI and tests call these. */

import { runGh, resolvePrRef, type GhRunner } from './gh.js';
import { addWatch, prWatchRoot, removeWatch, type PrWatchRecord } from './store.js';

export interface WatchBinding {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly role?: string;
}

/** Watches a PR for the directory (and session) it is bound to. A bare number is resolved in that directory. */
export async function addPrWatch(
  ref: string,
  binding: WatchBinding,
  runner: GhRunner = runGh,
  root: string = prWatchRoot(),
): Promise<PrWatchRecord> {
  const pr = await resolvePrRef(ref, runner, binding.cwd);
  return addWatch({ ...pr, ...binding, nowMs: Date.now() }, root);
}

/** Stops watching a PR. Returns false when it was not watched. */
export async function removePrWatch(
  ref: string,
  cwd: string,
  runner: GhRunner = runGh,
  root: string = prWatchRoot(),
): Promise<boolean> {
  const pr = await resolvePrRef(ref, runner, cwd);
  return removeWatch(pr.owner, pr.repo, pr.number, root);
}
