import { mkdir, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWriteJson } from '../lib/atomic-write.js';
import { lockPathFor, withFileLock } from '../lib/file-lock.js';
import { getOmcRoot, resolveSessionStateAnchor } from '../lib/worktree-paths.js';
const LOCK_TIMEOUT_MS = 10_000;
export function trackRecordKey(workerCli, role) {
    return `${workerCli}:${role}`;
}
/**
 * Role a worker is stored with, which keys its track record and profile: the role of its startup task,
 * else the configured role, else the agent type. Every site that reads or writes a worker's role uses this.
 */
export function workerRoleOf(assignedRole, configuredRole, agentType) {
    return assignedRole || configuredRole || agentType;
}
/** Tier from completions only: failures are recorded but do not lower trust. */
export function trustLevelFor(completions) {
    if (completions > 10)
        return 'proven';
    if (completions >= 4)
        return 'operational';
    if (completions >= 1)
        return 'tentative';
    return 'speculative';
}
export function trackRecordPath(cwd) {
    return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'state', 'team-track-record.json');
}
export async function readTrackRecord(cwd) {
    const path = trackRecordPath(cwd);
    let raw;
    try {
        raw = await readFile(path, 'utf-8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return {};
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Error(`team_track_record_invalid:${path}:not_json (fix or remove the file)`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`team_track_record_invalid:${path}`);
    }
    const record = {};
    for (const [key, value] of Object.entries(parsed)) {
        record[key] = isTrackRecordEntry(value) ? value : { completions: 0, failures: 0, reopened: 0, total_ms: 0 };
    }
    return record;
}
function isTrackRecordEntry(value) {
    if (value === null || typeof value !== 'object')
        return false;
    const entry = value;
    return ['completions', 'failures', 'reopened', 'total_ms'].every((field) => {
        const count = entry[field];
        return typeof count === 'number' && Number.isFinite(count) && count >= 0;
    });
}
/** Read-modify-write under a file lock, so concurrent completions never lose a count. */
export async function recordTrackRecordOutcome(cwd, key, outcome) {
    const path = trackRecordPath(cwd);
    await mkdir(dirname(path), { recursive: true });
    await withFileLock(lockPathFor(path), async () => {
        // A corrupt file is kept as `<path>.corrupt` and counting restarts, so it does not fail every later write.
        const record = await readTrackRecord(cwd).catch(async (error) => {
            if (!(error instanceof Error) || !error.message.startsWith('team_track_record_invalid:'))
                throw error;
            await rename(path, `${path}.corrupt`);
            return {};
        });
        const entry = record[key] ?? { completions: 0, failures: 0, reopened: 0, total_ms: 0 };
        record[key] = {
            ...entry,
            completions: entry.completions + (outcome.kind === 'completed' ? 1 : 0),
            failures: entry.failures + (outcome.kind === 'failed' ? 1 : 0),
            total_ms: entry.total_ms + outcome.durationMs,
        };
        await atomicWriteJson(path, record);
    }, { timeoutMs: LOCK_TIMEOUT_MS });
}
