/**
 * Durable queue of inbound replies waiting for injection into a session pane.
 *
 * A reply is enqueued before its platform offset is saved; when the enqueue throws, the offset stays and the
 * reply is fetched again. A delivered row keeps no text. Only the injection is retried: a failed row waits a
 * growing delay and goes `dead` after INGRESS_MAX_ATTEMPTS failures. `resubmit` puts a dead row back in line.
 * A row whose message waits in memory for its injection is held: no drain selects it again until `releaseHeld`
 * runs at the next start, which makes every held row due again.
 */
export declare const INGRESS_MAX_ATTEMPTS = 5;
export type IngressState = "pending" | "done" | "dead";
export interface IngressRow {
    id: number;
    platform: string;
    ts: string;
    payload: unknown;
    state: IngressState;
    attempts: number;
    lastError: string | null;
    /** Epoch milliseconds before which a pending row is not retried. */
    nextAt: number;
}
export interface IngressQueue {
    enqueue(platform: string, payload: unknown, now?: number): number;
    due(now: number, limit?: number): IngressRow[];
    markDone(id: number): void;
    markFailed(id: number, error: string, now: number): IngressRow;
    markDead(id: number, error: string): void;
    hold(id: number): void;
    releaseHeld(): number;
    resubmit(id: number, now: number): boolean;
    listDead(): IngressRow[];
    countByState(): Record<IngressState, number>;
    close(): void;
}
/**
 * `delivered`: the reply reached the pane. `retry`: nothing reached it, a later attempt may deliver. `dead`: it may have
 * reached the pane, so it is never retried. `held`: the message waits in memory for its injection, which settles the row.
 */
export type DeliveryOutcome = "delivered" | "retry" | "dead" | "held";
export interface DrainResult {
    delivered: number;
    failed: number;
}
/** Delay before the next attempt once `attempts` deliveries have failed: 1 s, 2 s, 4 s, 8 s, capped at 60 s. */
export declare function retryDelayMs(attempts: number): number;
/** Opens (creating if needed) the queue at `file`. Pass ":memory:" for a throwaway queue. */
export declare function openIngressQueue(file: string): IngressQueue;
/**
 * Delivers every due row once. `deliver` returns the outcome for the row; `retry`, and a throw, count as a failed
 * attempt, and `dead` moves the row to dead without another attempt.
 */
export declare function drainIngress(queue: IngressQueue, deliver: (row: IngressRow) => Promise<DeliveryOutcome>, now?: () => number): Promise<DrainResult>;
