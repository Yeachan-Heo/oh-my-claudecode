/**
 * Retention of the per-session state of subagents: the saved results (OMC_AGENT_RESULT=1, scripts/lib/agent-result-store.mjs), and the
 * structured yields, pending declarations and owned background jobs (OMC_AGENT_YIELD=1, OMC_BG_JOBS_GATE=1).
 *
 * cleanupTransientState (index.ts) calls sweepAgentResults at each SessionEnd, in every session of the project: a file whose modification time
 * is older than the retention is removed, and a directory of a session once it is empty. The directories are judged by their entries only,
 * never followed when they are links. removeEndingSessionAgentState removes the three new directories of the session that ends.
 */
import * as fs from 'fs';
import * as path from 'path';
const DEFAULT_RETENTION_DAYS = 14;
// Work of one sweep (ms); what is left waits for the next SessionEnd.
const SWEEP_BUDGET_MS = 500;
const DAY_MS = 24 * 3600 * 1000;
/** Per-session directories of the subagent state written by the hooks (see scripts/lib/agent-yield.mjs and scripts/lib/owned-jobs.mjs). */
export const AGENT_YIELD_DIRS = ['agent-yields', 'agent-declarations', 'owned-jobs'];
const SESSION_ID_SAFE = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * OMC_AGENT_RESULT_RETENTION_DAYS: days a saved result is kept, a whole number from 1 to 99999 (unset or empty: 14). Any other value gives 0,
 * which keeps every result.
 */
export function agentResultRetentionDays(env = process.env) {
    const raw = (env.OMC_AGENT_RESULT_RETENTION_DAYS ?? '').trim();
    if (!raw)
        return DEFAULT_RETENTION_DAYS;
    return /^[1-9]\d{0,4}$/.test(raw) ? Number(raw) : 0;
}
/**
 * Removes the files under the given per-session directories of `sessionsDir` whose modification time is older than `days`, and each of
 * those directories once it is empty. Returns the number of files removed.
 */
export function sweepAgentResults(sessionsDir, days, now = Date.now(), dirNames = ['agent-results']) {
    const deadline = Date.now() + SWEEP_BUDGET_MS;
    const cutoff = now - days * DAY_MS;
    let removed = 0;
    let sessions;
    try {
        sessions = fs.readdirSync(sessionsDir);
    }
    catch {
        return 0;
    }
    for (const sessionId of sessions) {
        for (const dirName of dirNames) {
            const dir = path.join(sessionsDir, sessionId, dirName);
            let entries;
            try {
                if (!fs.lstatSync(dir).isDirectory())
                    continue;
                entries = fs.readdirSync(dir);
            }
            catch {
                continue;
            }
            for (const entry of entries) {
                if (Date.now() >= deadline)
                    return removed;
                // Records (.json) and their mutation locks (.json.mutation.lock) are the files these directories hold.
                if (!entry.endsWith('.json') && !entry.endsWith('.lock'))
                    continue;
                const file = path.join(dir, entry);
                try {
                    const stat = fs.lstatSync(file);
                    if (stat.isFile() && stat.mtimeMs < cutoff) {
                        fs.unlinkSync(file);
                        removed++;
                    }
                }
                catch { /* vanished or unreadable: left for the next sweep */ }
            }
            try {
                if (fs.readdirSync(dir).length === 0)
                    fs.rmdirSync(dir);
            }
            catch { /* not empty, or gone */ }
        }
    }
    return removed;
}
/**
 * Removes the subagent state of the session that ends: its agent-yields, agent-declarations and owned-jobs directories. The session is over
 * when SessionEnd runs, so nothing of it is read again. Returns the number of directories removed.
 */
export function removeEndingSessionAgentState(sessionsDir, sessionId) {
    if (!SESSION_ID_SAFE.test(sessionId))
        return 0;
    let removed = 0;
    for (const dirName of AGENT_YIELD_DIRS) {
        const dir = path.join(sessionsDir, sessionId, dirName);
        try {
            if (!fs.lstatSync(dir).isDirectory())
                continue;
            fs.rmSync(dir, { recursive: true, force: true });
            removed++;
        }
        catch { /* absent or unreadable: nothing to remove */ }
    }
    return removed;
}
