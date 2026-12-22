/**
 * Review records: one line per SubagentStop of a code-reviewer, architect or critic agent, written
 * by the SubagentStop hook. The strict final gate of ultragoal reads them; each record names the
 * tree it judged (head and dirtyHash) and carries the verdict parsed from the report.
 */
export declare const REVIEW_RECORDS_FILE = "review-records.jsonl";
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
export declare function appendReviewRecord(cwd: string, record: ReviewRecord): void;
/** Every record in file order. A line that is not a JSON object is skipped. */
export declare function readReviewRecords(cwd: string): ReviewRecord[];
