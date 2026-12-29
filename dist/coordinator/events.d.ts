import { appendCoordinatorEvent } from '../../scripts/lib/coordinator-events.mjs';
/**
 * Reader of the event log. A row's sequence number is its line number (1-based) in the file: the rows are only ever
 * appended, so a number never moves. A line that is not JSON (a write cut short) keeps its number and is skipped.
 */
export interface CoordinatorEvent {
    seq: number;
    event_id: string;
    created_at: string;
    type: string;
    session_id?: string;
    [field: string]: unknown;
}
export { appendCoordinatorEvent };
export declare function readEvents(key: string, afterSeq?: number, limit?: number): CoordinatorEvent[];
/** Every row of the log, oldest first. For readers that must see all of it (open gates, expiries), not a page. */
export declare function readAllEvents(key: string): CoordinatorEvent[];
/** The highest sequence number of the log (0 when there are no rows). */
export declare function lastSeq(key: string): number;
/** Waits up to timeoutMs for the first row after afterSeq. Returns the rows found, and timed_out when none came in time. */
export declare function watchEvents(key: string, afterSeq: number, timeoutMs: number): Promise<{
    events: CoordinatorEvent[];
    timed_out: boolean;
}>;
