/**
 * Review records: one line per SubagentStop of a code-reviewer, architect or critic agent, written
 * by the SubagentStop hook. The strict final gate of ultragoal reads them; each record names the
 * tree it judged (head and dirtyHash) and carries the verdict parsed from the report.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOmcRoot, resolveSessionStateAnchor } from '../lib/worktree-paths.js';
export const REVIEW_RECORDS_FILE = 'review-records.jsonl';
/** Same directory as ultragoalDir(cwd) without a plan id; computed here to keep this module free of an import cycle with artifacts.ts. */
function reviewRecordsRoot(cwd) {
    return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'ultragoal');
}
function reviewRecordsPath(cwd) {
    return join(reviewRecordsRoot(cwd), REVIEW_RECORDS_FILE);
}
export function appendReviewRecord(cwd, record) {
    const path = reviewRecordsPath(cwd);
    mkdirSync(reviewRecordsRoot(cwd), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`);
}
/** Every record in file order. A line that is not a JSON object is skipped. */
export function readReviewRecords(cwd) {
    let text;
    try {
        text = readFileSync(reviewRecordsPath(cwd), 'utf8');
    }
    catch {
        return [];
    }
    const records = [];
    for (const line of text.split('\n')) {
        if (!line.trim())
            continue;
        try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
                records.push(parsed);
        }
        catch {
            // A torn or foreign line is not a record.
        }
    }
    return records;
}
