/**
 * Per-command memory of `omc ralph verify` results, opt-in via OMC_RALPH_VERIFY_REUSE=1.
 *
 * An entry is reusable only while the working tree is the one it was produced on: the same
 * HEAD and the same tree digest (see lib/tree-binding). The file sits beside the session
 * baseline, so it lives under the same state root as the other ralph state.
 */
import * as fs from 'fs';
import { dirname, join } from 'path';
export const VERIFY_CACHE_FILENAME = 'ralph-verify-cache.json';
/** The cache path for a session whose baseline file is at `baselineFile`. */
export function verifyCachePath(baselineFile) {
    return join(dirname(baselineFile), VERIFY_CACHE_FILENAME);
}
/** A missing or unreadable cache is an empty cache: every command then runs. */
export function readVerifyCache(path) {
    try {
        const parsed = JSON.parse(fs.readFileSync(path, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    }
    catch {
        return {};
    }
}
/** The stored result for `command`, when it was produced on exactly this HEAD and tree. */
export function cachedResultFor(cache, command, binding) {
    const entry = cache[command];
    if (!entry || binding.head === null || binding.dirtyHash === null)
        return null;
    if (entry.head !== binding.head || entry.dirtyHash !== binding.dirtyHash)
        return null;
    return Array.isArray(entry.result?.signatures) ? entry.result : null;
}
/** A timed-out or unrunnable result says nothing about the tree, so it is never remembered. */
export function isRememberable(result) {
    return !result.timedOut && !result.unrunnable;
}
/** Returns false when the cache could not be written; the gate result stands either way. */
export function writeVerifyCache(path, cache) {
    try {
        fs.mkdirSync(dirname(path), { recursive: true });
        fs.writeFileSync(path, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
        return true;
    }
    catch {
        return false;
    }
}
