export interface LedgerRecord {
    v: 1;
    id: string;
    key: string;
    event: string;
    ts: string;
    source: string;
    session: string;
    project: string | null;
    keywords: string[];
}
export type LedgerInput = Record<string, unknown>;
export type AppendOutcome = "appended" | "duplicate";
export interface LedgerQuery {
    project?: string;
    sessionId?: string;
    event?: string;
    since?: string;
    until?: string;
    keywords?: string[];
    limit?: number;
}
export interface LedgerVerifyError {
    file: string;
    line?: number;
    message: string;
}
export interface LedgerVerifyResult {
    ok: boolean;
    errors: LedgerVerifyError[];
}
export interface CompactionResult {
    ran: boolean;
    compacted: number;
    expired: number;
}
/**
 * Append one notification event. Resolves "appended" after the line is
 * fsynced, "duplicate" when the key is already in the day segment, and
 * rejects (writing nothing) on a forbidden field, an oversized record or any
 * I/O error.
 */
export declare function appendEvent(event: string, data: LedgerInput): Promise<AppendOutcome>;
/**
 * Validate an event and build its record. Writes nothing; throws on a forbidden
 * field, a missing session or an oversized record.
 */
export declare function prepareLedgerRecord(event: string, data: LedgerInput): LedgerRecord;
/**
 * True when the day segment of the record already holds its key. A read error counts
 * as not recorded, so the notification is sent. The check is not held across the send:
 * it suppresses sequential retries only, not two concurrent calls with the same key.
 */
export declare function isLedgerRecorded(record: LedgerRecord): boolean;
/**
 * Append a prepared record. Resolves "appended" after the line is fsynced and
 * "duplicate" when the key is already in the day segment; rejects on any I/O error.
 */
export declare function appendRecord(record: LedgerRecord): Promise<AppendOutcome>;
/**
 * Whether the record that appendEvent would write for this event and data is
 * already in its day segment. Writes nothing.
 */
export declare function hasLedgerRecord(event: string, data: LedgerInput): boolean;
/** Query raw segments, newest first. Returns at most 200 records. */
export declare function queryLedger(query: LedgerQuery): LedgerRecord[];
/**
 * Compact raw segments older than seven days into summaries, at most once an
 * hour and at most 5000 records per pass. Summaries older than ninety days are
 * deleted. A raw segment is removed only after its summary is written.
 */
export declare function compactLedger(nowMs?: number): CompactionResult;
/**
 * Check raw segments: closed field set, key shape, UTC day against the file
 * name, field bounds and duplicate keys. Messages name the field, never its
 * value.
 */
export declare function verifyLedger(): LedgerVerifyResult;
/** Counts for `omc ledger status`. Contains no record content. */
export declare function ledgerStatus(): {
    rawSegments: number;
    rawRecords: number;
    summarySegments: number;
    lastCompactionAt: string | null;
};
