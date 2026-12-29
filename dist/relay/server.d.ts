/**
 * Relay receiver (`omc relay serve`, opt-in). Accepts the signed deliveries of the
 * notification outbox on POST /ingest. A delivery is acknowledged only after its
 * record is written and fsynced.
 *
 * A notification is recorded in the event ledger under event "received" with the
 * sending session as the namespace. The X-Request-ID is the record's event id, so a
 * repeat is recognised, and created_at (set by the sender once, on every attempt) is
 * the record's timestamp, so a repeat sent on another day is recognised too.
 *
 * Observation deliveries are refused with 422: nothing reads them yet, so none are
 * stored. The sender does not retry a 422.
 *
 * A body is read and its signature checked as its request arrives. Only the
 * duplicate check and the write run one at a time, so a slow or abandoned upload
 * never holds up another delivery.
 */
import { type Server } from "node:http";
export declare const RELAY_DEFAULT_PORT = 25295;
export interface RelayOptions {
    secret: string;
    now?: () => number;
    /** How long a body may take to arrive before the request is answered 408. */
    bodyTimeoutMs?: number;
}
/** A server whose duplicate checks and writes run one at a time. */
export declare function createRelayServer(options: RelayOptions): Server;
