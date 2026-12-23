/**
 * Review records: one line per SubagentStop of a code-reviewer, architect or critic agent, written
 * by the SubagentStop hook. The strict final gate of ultragoal reads them; each record names the
 * tree it judged (head and dirtyHash) and carries the verdict parsed from the report.
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOmcRoot, resolveSessionStateAnchor } from '../lib/worktree-paths.js';

export const REVIEW_RECORDS_FILE = 'review-records.jsonl';

export interface ReviewRecord {
  ts: string;
  session_id: string;
  agent_id: string;
  agent_type: string;
  head: string | null;
  dirtyHash: string | null;
  startDirtyHash: string | null;
  verdict: string | null;
  source: 'handback' | 'last_assistant_message';
  valid: boolean;
  invalidReason: 'tree_changed_during_review' | 'no_binding' | null;
}

/** Same directory as ultragoalDir(cwd) without a plan id; computed here to keep this module free of an import cycle with artifacts.ts. */
function reviewRecordsRoot(cwd: string): string {
  return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'ultragoal');
}

function reviewRecordsPath(cwd: string): string {
  return join(reviewRecordsRoot(cwd), REVIEW_RECORDS_FILE);
}

export function appendReviewRecord(cwd: string, record: ReviewRecord): void {
  const path = reviewRecordsPath(cwd);
  mkdirSync(reviewRecordsRoot(cwd), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

/** Every record in file order. A line that is not a JSON object is skipped. */
export function readReviewRecords(cwd: string): ReviewRecord[] {
  let text: string;
  try {
    text = readFileSync(reviewRecordsPath(cwd), 'utf8');
  } catch {
    return [];
  }
  const records: ReviewRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed as ReviewRecord);
    } catch {
      // A torn or foreign line is not a record.
    }
  }
  return records;
}
