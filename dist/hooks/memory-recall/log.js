/**
 * Append-only log of the recall hook under .omc/state/memory-recall/: shadow rows (what the on mode would inject),
 * read by `omc memory recall-log`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
function logDir(root) {
    return join(getOmcRoot(root), 'state', 'memory-recall');
}
export function shadowPath(root) {
    return join(logDir(root), 'shadow.jsonl');
}
export function recallFailedLogPath(root) {
    return join(logDir(root), 'recall-failed.jsonl');
}
function appendLine(path, value) {
    mkdirSync(join(path, '..'), { recursive: true });
    appendFileSync(path, `${JSON.stringify(value)}\n`);
}
export function appendShadow(root, row) {
    appendLine(shadowPath(root), row);
}
export function appendRecallFailed(root, row) {
    appendLine(recallFailedLogPath(root), row);
}
/** The last `count` shadow rows, oldest first. Lines that do not parse are skipped. */
export function readShadowTail(root, count) {
    const path = shadowPath(root);
    if (!existsSync(path))
        return [];
    const rows = [];
    for (const line of readFileSync(path, 'utf-8').split('\n')) {
        if (!line.trim())
            continue;
        try {
            rows.push(JSON.parse(line));
        }
        catch {
            // A torn line is skipped; the rest of the log still reads.
        }
    }
    return rows.slice(Math.max(0, rows.length - count));
}
