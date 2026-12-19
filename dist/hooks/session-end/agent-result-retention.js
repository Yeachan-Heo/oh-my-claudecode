/**
 * Retention of the saved subagent results (OMC_AGENT_RESULT=1, written by scripts/lib/agent-result-store.mjs).
 *
 * cleanupTransientState (index.ts) calls sweepAgentResults at each SessionEnd, in every session of the project: a result whose file is older
 * than the retention is removed, and the agent-results directory of a session once it is empty. The directory is judged by its entries only,
 * never followed when it is a link.
 */
import * as fs from 'fs';
import * as path from 'path';
const DEFAULT_RETENTION_DAYS = 14;
// Work of one sweep (ms); what is left waits for the next SessionEnd.
const SWEEP_BUDGET_MS = 500;
const DAY_MS = 24 * 3600 * 1000;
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
 * Removes the saved results under `sessionsDir` whose modification time is older than `days`, and the agent-results directory of each session
 * it leaves empty. Returns the number of files removed.
 */
export function sweepAgentResults(sessionsDir, days, now = Date.now()) {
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
        const dir = path.join(sessionsDir, sessionId, 'agent-results');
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
            if (!entry.endsWith('.json'))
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
    return removed;
}
