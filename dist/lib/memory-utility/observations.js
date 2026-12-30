/**
 * The observation store: one JSON line per observation in .omc/memory/utility/observations.jsonl. Rows carry memory
 * ids, labels and evidence tiers only; no memory text, prompt or tool output is stored.
 */
import { createHash } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../worktree-paths.js';
import { OBSERVATION_SCHEMA, UTILITY_EVIDENCE, UTILITY_LABELS, } from './types.js';
/** OMC_MEMORY_UTILITY=1 turns the observation hooks, the owner feedback and the ranking effect on. Default off. */
export function utilityEnabled(env = process.env) {
    return env.OMC_MEMORY_UTILITY === '1';
}
export function utilityDir(root) {
    return join(getOmcRoot(root), 'memory', 'utility');
}
export function observationsPath(root) {
    return join(utilityDir(root), 'observations.jsonl');
}
/** sha256 of the JSON of the parts: the same parts give the same id. */
export function observationId(parts) {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
/** A row the store and the reducer accept. The id count must fit the scope: one for item, at least one for set. */
export function isUtilityObservation(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const row = value;
    if (row.schema !== OBSERVATION_SCHEMA)
        return false;
    if (typeof row.observation_id !== 'string' || row.observation_id === '')
        return false;
    if (typeof row.created_at !== 'string')
        return false;
    if (!UTILITY_LABELS.includes(row.label))
        return false;
    if (!UTILITY_EVIDENCE.includes(row.evidence))
        return false;
    const memoryIds = row.memory_ids;
    if (!Array.isArray(memoryIds))
        return false;
    const ids = memoryIds;
    if (!ids.every(id => typeof id === 'string' && id !== ''))
        return false;
    if (row.scope === 'item')
        return ids.length === 1;
    return row.scope === 'set' && ids.length > 0;
}
export function appendObservation(root, observation) {
    mkdirSync(utilityDir(root), { recursive: true });
    appendFileSync(observationsPath(root), `${JSON.stringify(observation)}\n`, { mode: 0o600 });
}
/** Every valid row in file order. A damaged or foreign line is skipped, not an error. */
export function readObservations(root) {
    const path = observationsPath(root);
    if (!existsSync(path))
        return [];
    const rows = [];
    for (const line of readFileSync(path, 'utf-8').split('\n')) {
        if (line.trim() === '')
            continue;
        try {
            const parsed = JSON.parse(line);
            if (isUtilityObservation(parsed))
                rows.push(parsed);
        }
        catch {
            // A line that is not JSON is skipped.
        }
    }
    return rows;
}
