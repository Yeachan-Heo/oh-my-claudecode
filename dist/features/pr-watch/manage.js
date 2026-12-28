/** Adding and removing watches by PR URL or number; the CLI and tests call these. */
import { runGh, resolvePrRef } from './gh.js';
import { addWatch, prWatchRoot, removeWatch } from './store.js';
/** Watches a PR for the directory (and session) it is bound to. A bare number is resolved in that directory. */
export async function addPrWatch(ref, binding, runner = runGh, root = prWatchRoot()) {
    const pr = await resolvePrRef(ref, runner, binding.cwd);
    return addWatch({ ...pr, ...binding, nowMs: Date.now() }, root);
}
/** Stops watching a PR. Returns false when it was not watched. */
export async function removePrWatch(ref, cwd, runner = runGh, root = prWatchRoot()) {
    const pr = await resolvePrRef(ref, runner, cwd);
    return removeWatch(pr.owner, pr.repo, pr.number, root);
}
