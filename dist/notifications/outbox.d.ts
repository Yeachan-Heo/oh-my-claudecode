export declare const REQUEST_ID_HEADER = "X-Request-ID";
export declare const SIGNATURE_HEADER = "X-Hub-Signature-256";
export type OutboxKind = "notify" | "observation";
export interface OutboxInput {
    kind: OutboxKind;
    url: string;
    method: "POST" | "PUT";
    secretEnv: string | null;
    /** The sessions the delivery belongs to, possibly none. A drain removes the delivery unsent once any of them is off-record. */
    sessionIds: string[];
    /** When the delivery was created. Every attempt sends it as created_at, so the relay files a repeat under the same day. */
    createdAt: string;
    /** Relay deliveries: the 0600 file that holds the bearer secret, read at send time (the secret is never queued). */
    bearerFile?: string;
    /** Set for a webhook body template: the body is sent as written, with no created_at or sent_at added. */
    exactBody?: true;
    body: Record<string, unknown>;
}
export interface OutboxEntry extends OutboxInput {
    v: 1;
    id: string;
    queuedAt: string;
}
export interface DrainReport {
    sent: number;
    corrupt: number;
    expired: number;
    /** An observation the relay refused with 422: removed, not kept, since nothing reads it. */
    refused: number;
    /** A delivery whose session was off-record when it was due: removed, not sent. */
    offRecord: number;
    pending: number;
}
export declare function outboxEnabled(env?: NodeJS.ProcessEnv): boolean;
/** https always; plain http only to a loopback literal, and only with the switch. */
export declare function isAcceptedWebhookUrl(url: string, env?: NodeJS.ProcessEnv): boolean;
/** The remote observation target: https, or plain http to a loopback literal. */
export declare function isAcceptedRelayUrl(url: string): boolean;
export declare function outboxRoot(): string;
/** Counts of queued (including deliveries a running drain has claimed), corrupt and expired deliveries. Contains no delivery content. */
export declare function outboxStatus(): {
    queued: number;
    corrupt: number;
    expired: number;
};
/**
 * The sessions of a delivery: the payload's (a graph run, a cron job) and the Claude Code session that sent it, as
 * notify() checks both at send time.
 */
export declare function deliverySessionIds(payloadSessionId: unknown): string[];
/** Writes one delivery to the queue under its id. */
export declare function enqueueDelivery(id: string, input: OutboxInput, now?: number): void;
/**
 * The copy of a delivery body that may lie on disk until a later drain sends it. Undefined when the secret store cannot
 * be read: there is nothing to mask with, so the delivery is not written.
 */
export declare function maskedQueueBody(body: Record<string, unknown>): Record<string, unknown> | undefined;
/**
 * Queues a delivery and starts a detached drain, so the caller never waits for
 * the network. Never throws: a queue failure must not affect the hook.
 */
export declare function queueDelivery(id: string, input: OutboxInput): boolean;
/**
 * Starts a drain after a successful delivery while deliveries are still queued, so
 * a receiver that is back after an outage gets its backlog on the next success.
 * At most one drain a minute. Never throws.
 */
export declare function drainAfterSuccess(now?: number): void;
/**
 * Queues one captured observation for the relay (OMC_OBS_REMOTE=1). OMC_OBS_REMOTE_URL
 * names the relay and OMC_OBS_REMOTE_SECRET_ENV names the variable with its secret. The
 * event is already masked by the capture. Returns false when any of these is missing or
 * the URL is not accepted; nothing is queued then.
 */
export declare function queueObservation(event: Record<string, unknown>, env?: NodeJS.ProcessEnv): boolean;
/**
 * Arguments of the flush child for the module at moduleUrl. In the CLI bundle
 * (bridge/cli.cjs) the child runs `relay flush` on that file: importing the bundle
 * would run the whole CLI, and without a subcommand its default action launches
 * Claude Code. In the MCP bundle (bridge/mcp-server.cjs) it runs `relay flush` on
 * the sibling CLI bundle, since importing that bundle would start another MCP
 * server without exporting drainOutbox. Elsewhere (the dist build) the child
 * imports the module and drains it.
 */
export declare function flushChildArgs(moduleUrl: string): string[];
/** The HMAC secret named by an environment variable, or undefined when it is not set. */
export declare function resolveSecret(name: string): string | undefined;
/** `sha256=<hex>` over the exact bytes of the body. */
export declare function signBody(secret: string, rawBody: string): string;
/**
 * One signed POST (or PUT). Unless exactBody is set, the body gets sent_at, so the
 * signed bytes carry the send time. A secret adds X-Hub-Signature-256 over those bytes.
 */
export declare function postDelivery(input: {
    id: string;
    url: string;
    method: "POST" | "PUT";
    headers: Record<string, string>;
    body: Record<string, unknown>;
    createdAt: string;
    exactBody?: boolean;
    secret?: string;
    fetchImpl?: typeof fetch;
}): Promise<Response>;
/**
 * Sends the queued deliveries, oldest first, 16 at a time. Each batch is claimed
 * just before it is sent, so concurrent drains send each delivery once, and a drain
 * that runs long never holds claims old enough to look abandoned. 2xx removes the
 * file; 400, 413 and 422 move it to corrupt/, except that a 422 for an observation
 * removes it (refused); a delivery older than seven days moves
 * to expired/ without a request; a delivery whose session is off-record is removed without a request;
 * anything else returns to the queue for the next drain.
 * A claim that a drain left unfinished for ten minutes returns to the queue too.
 */
export declare function drainOutbox(options?: {
    fetchImpl?: typeof fetch;
    now?: number;
}): Promise<DrainReport>;
