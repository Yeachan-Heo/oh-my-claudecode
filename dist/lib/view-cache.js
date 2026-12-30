/**
 * Memory of the view results of gitlab_view: one JSON file per view, in the plugin data directory
 * (outside a plugin, in the OMC state directory). The file name is a hash of the credential fingerprint of the caller,
 * the provider, the target, the kind, the number and the comments flag, so neither a token nor a config file is ever
 * written. Ported from the view cache of gajae-code (packages/coding-agent/src/tools/github-cache.ts, MIT): the TTL
 * rules, the single background refresh per view and the freshness notes follow it. The store is JSON files, not SQLite,
 * because the plugin may run without better-sqlite3.
 */
import { createHash } from 'crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { atomicWriteJsonSync } from './atomic-write.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
const DEFAULT_SOFT_TTL_SEC = 300;
const DEFAULT_HARD_TTL_SEC = 7 * 24 * 60 * 60;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const VIEW_FILE = /^[0-9a-f]{64}\.json$/;
let lastSweepAt;
// One background refresh per view file: a second stale read while it runs does not start another.
const refreshing = new Map();
const message = (error) => (error instanceof Error ? error.message : String(error));
/** A TTL variable in seconds: a non-negative number, anything else (unset, empty, negative, not a number) means the default. */
function ttlMs(value, fallbackSec) {
    const sec = value === undefined || value.trim() === '' ? Number.NaN : Number(value);
    return (Number.isFinite(sec) && sec >= 0 ? sec : fallbackSec) * 1000;
}
function softTtlMs() {
    return ttlMs(process.env.OMC_GITHUB_CACHE_SOFT_TTL_SEC, DEFAULT_SOFT_TTL_SEC);
}
function hardTtlMs() {
    return ttlMs(process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC, DEFAULT_HARD_TTL_SEC);
}
function cacheDir() {
    const pluginData = process.env.CLAUDE_PLUGIN_DATA;
    return pluginData ? join(pluginData, 'view-cache') : getGlobalOmcStatePath('view-cache');
}
/**
 * Fingerprint of the credentials in use, or undefined when there are none. The caller lists the parts (the host, the
 * token values, the config files); the fingerprint hashes them, so a stored view is handed out only to the same
 * credentials. The account is not asked: that call would cost a round trip on every read from memory.
 */
export function credentialFingerprint(parts) {
    if (parts === undefined)
        return undefined;
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
/** The file that holds one view: a hash of the fingerprint, the provider, the target, the kind, the number and the comments flag. */
export function viewFileName(authKey, request) {
    const { provider, target, kind, number, comments } = request;
    return `${createHash('sha256').update(`${authKey}|${provider}|${target}|${kind}|${number}|${comments}`).digest('hex')}.json`;
}
function isStoredView(value) {
    const view = value;
    return typeof view === 'object' && view !== null && typeof view.fetchedAt === 'number' && typeof view.text === 'string';
}
function readStoredView(dir, file) {
    try {
        const value = JSON.parse(readFileSync(join(dir, file), 'utf8'));
        return isStoredView(value) ? value : undefined;
    }
    catch {
        return undefined;
    }
}
/** Best effort: a view that cannot be stored is still returned, and the reason goes to stderr. */
function writeStoredView(dir, file, view) {
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        atomicWriteJsonSync(join(dir, file), view);
    }
    catch (error) {
        console.error(`view cache: the view was not stored: ${message(error)}`);
    }
}
function removeStoredView(dir, file) {
    try {
        rmSync(join(dir, file), { force: true });
    }
    catch (error) {
        console.error(`view cache: could not remove a stored view: ${message(error)}`);
    }
}
/** Drops the stored views of one number under the caller's credentials, so the next read is fetched again. */
export function dropStoredViews(request) {
    if (request.authKey === undefined)
        return;
    const dir = cacheDir();
    for (const kind of request.kinds) {
        for (const comments of [false, true]) {
            const { provider, target, number } = request;
            removeStoredView(dir, viewFileName(request.authKey, { provider, target, kind, number, comments }));
        }
    }
}
/** Removes the stored views past the hard TTL (and unreadable ones) at most once per SWEEP_INTERVAL_MS in this process. */
function sweepIfDue(dir, hardMs, now) {
    if (lastSweepAt !== undefined && now - lastSweepAt < SWEEP_INTERVAL_MS)
        return;
    lastSweepAt = now;
    let files;
    try {
        files = readdirSync(dir);
    }
    catch {
        return; // no directory yet: nothing is stored
    }
    for (const file of files) {
        if (!VIEW_FILE.test(file))
            continue;
        const stored = readStoredView(dir, file);
        if (stored === undefined || now - stored.fetchedAt > hardMs)
            removeStoredView(dir, file);
    }
}
function scheduleRefresh(dir, file, fetchView) {
    if (refreshing.has(file))
        return;
    const job = fetchView()
        .then((text) => {
        writeStoredView(dir, file, { fetchedAt: Date.now(), text });
    })
        .catch((error) => {
        console.error(`view cache: background refresh failed: ${message(error)}`);
    })
        .finally(() => {
        refreshing.delete(file);
    });
    refreshing.set(file, job);
}
/** The first line of a view: how old the text is. Shown outside the untrusted frame. */
export function formatFreshnessNote(status, fetchedAt, now = Date.now()) {
    if (status === 'miss')
        return 'Fetched live';
    if (status === 'disabled')
        return 'Cache disabled; fetched live';
    const ageSec = Math.max(0, Math.round((now - fetchedAt) / 1000));
    const human = ageSec < 60 ? `${ageSec}s ago` : ageSec < 3600 ? `${Math.round(ageSec / 60)}m ago` : `${Math.round(ageSec / 3600)}h ago`;
    if (status === 'stale')
        return `Cached: ${human} (refreshing in background)`;
    return `Cached: ${human}`;
}
/**
 * The view of the request: from memory when a stored view is within the soft TTL; a stored view past the soft TTL but
 * within the hard TTL is returned at once and refreshed in the background; otherwise it is fetched now. Nothing is read
 * from memory when `refresh` is set. A failed fetch rejects, and nothing is stored.
 */
export async function getView(request) {
    const { authKey } = request;
    if (authKey === undefined) {
        return { text: await request.fetchView(), status: 'disabled', fetchedAt: Date.now() };
    }
    const dir = cacheDir();
    const now = Date.now();
    const hardMs = hardTtlMs();
    sweepIfDue(dir, hardMs, now);
    const file = viewFileName(authKey, request);
    if (!request.refresh) {
        const stored = readStoredView(dir, file);
        if (stored !== undefined && now - stored.fetchedAt <= hardMs) {
            if (now - stored.fetchedAt <= softTtlMs()) {
                return { text: stored.text, status: 'fresh', fetchedAt: stored.fetchedAt };
            }
            scheduleRefresh(dir, file, request.fetchView);
            return { text: stored.text, status: 'stale', fetchedAt: stored.fetchedAt };
        }
    }
    const text = await request.fetchView();
    const fetchedAt = Date.now();
    writeStoredView(dir, file, { fetchedAt, text });
    return { text, status: 'miss', fetchedAt };
}
