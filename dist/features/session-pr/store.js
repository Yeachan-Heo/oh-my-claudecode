import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getOmcRoot, resolveSessionStatePaths, validateSessionId } from '../../lib/worktree-paths.js';
/** Environment switch that enables `omc pr` and `omc session search --pr`. Default off. */
export const SESSION_PR_SWITCH = 'OMC_SESSION_PR';
const PR_FILE_NAME = 'pr.json';
export function requireSessionPrSwitch() {
    if (process.env.OMC_SESSION_PR !== '1') {
        throw new Error(`Pull request binding is disabled. Set ${SESSION_PR_SWITCH}=1 to enable it.`);
    }
}
/** Launch session id variables in precedence order. Claude Code exports CLAUDE_CODE_SESSION_ID to Bash. */
const LAUNCH_SESSION_ID_ENV = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID'];
/** Session id from `--session`, else the first non-empty launch session id variable. */
export function resolveSessionId(explicit) {
    const candidate = explicit
        ?? LAUNCH_SESSION_ID_ENV.map((key) => process.env[key]?.trim()).find((value) => !!value);
    if (!candidate)
        return undefined;
    validateSessionId(candidate);
    return candidate;
}
function prFilePath(directory, sessionId) {
    return resolveSessionStatePaths('pr', sessionId, directory, { fileName: PR_FILE_NAME }).sessionScoped;
}
function isBinding(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const entry = value;
    return typeof entry.repository === 'string'
        && Number.isSafeInteger(entry.number)
        && typeof entry.url === 'string'
        && typeof entry.state === 'string'
        && typeof entry.boundAt === 'string';
}
export function readPullRequestBindings(directory, sessionId) {
    const path = prFilePath(directory, sessionId);
    if (!existsSync(path))
        return [];
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    if (!Array.isArray(parsed.bindings) || !parsed.bindings.every(isBinding)) {
        throw new Error(`Malformed ${PR_FILE_NAME} for session ${sessionId}: ${path}`);
    }
    return parsed.bindings;
}
export function writePullRequestBindings(directory, sessionId, bindings) {
    const file = { bindings };
    atomicWriteJsonSync(prFilePath(directory, sessionId), file);
}
/** Session ids under the state root that have a `pr.json`, sorted. Process-scoped ids are skipped. */
function sessionIdsWithPullRequests(directory) {
    const sessionsRoot = join(getOmcRoot(directory), 'state', 'sessions');
    if (!existsSync(sessionsRoot))
        return [];
    const ids = [];
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('pid-'))
            continue;
        try {
            validateSessionId(entry.name);
        }
        catch {
            continue;
        }
        if (existsSync(join(sessionsRoot, entry.name, PR_FILE_NAME)))
            ids.push(entry.name);
    }
    return ids.sort();
}
/** Bindings of one session, or of every session, optionally narrowed to one pull request number. */
export function listPullRequestBindings(options) {
    const sessionIds = options.sessionId !== undefined
        ? [options.sessionId]
        : sessionIdsWithPullRequests(options.directory);
    const entries = [];
    for (const sessionId of sessionIds) {
        for (const binding of readPullRequestBindings(options.directory, sessionId)) {
            if (options.prNumber !== undefined && binding.number !== options.prNumber)
                continue;
            entries.push({ sessionId, binding });
        }
    }
    return entries;
}
