/**
 * Relay adapter (opt-in: OMC_RELAY=1). The agent holds no platform token: it sends through a relay connector that runs
 * on another machine or account, and it reads replies from the connector's inbound buffer. The connector URL comes from
 * adapters.relay in the notification config and must be https, or plain http to a loopback literal. The bearer secret
 * comes from the 0600 file that `omc relay enroll` writes.
 *
 * The connector API (all under /relay, bearer auth): GET capabilities, POST send, GET inbound?after=&wait=.
 * A failed send is queued in the delivery outbox when OMC_NOTIFY_OUTBOX=1.
 */
import type { InboundMessage } from "../inbound-router.js";
import { readRelaySecret } from "../../relay/secret-file.js";
import type { NotificationPayload, NotificationResult, RelayAdapterConfig } from "../types.js";
import type { InboundHandler } from "./registry.js";
export declare const RELAY_PLATFORM_ID = "relay";
/**
 * Request budgets, in ms. A relay send is the capabilities lookup plus the send: 11 s in all, which leaves 4 s of the
 * dispatcher's 15 s overall limit for scheduling and for the other platforms' sends.
 */
export declare const RELAY_CAPABILITIES_TIMEOUT_MS = 3000;
export declare const RELAY_SEND_TIMEOUT_MS = 8000;
export declare const RELAY_BUTTONS: readonly {
    text: string;
    data: string;
}[];
/** One reply record as the connector serves it from its inbound buffer. */
export interface RelayInboundRecord {
    seq: number;
    platform: string;
    chat: string;
    reply_to_message_id?: string;
    sender: string;
    sender_id: string;
    text: string;
}
export interface RelaySendOptions {
    config: RelayAdapterConfig;
    secret: string;
    fetchImpl?: typeof fetch;
    /** Same key on every attempt of one notification; generated when omitted. */
    idempotencyKey?: string;
    /** The secret file, so a failed send can be queued without the secret. Queueing happens only with OMC_NOTIFY_OUTBOX=1. */
    secretFile?: string;
}
export interface RelayInboundOptions {
    config: RelayAdapterConfig;
    secret: string;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    cursorFile?: string;
    fetchImpl?: typeof fetch;
    /** Waits between retries; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/** The connector's capabilities: send and buttons. Empty when the connector cannot be asked. */
export declare function relayCapabilities(config: RelayAdapterConfig, secret: string, fetchImpl?: typeof fetch): Promise<string[]>;
/**
 * Send one notification through the connector. An approval request carries buttons only when the connector advertises
 * them; otherwise it is plain text. Never throws: the result reports the failure.
 */
export declare function sendRelay(payload: NotificationPayload, options: RelaySendOptions): Promise<NotificationResult>;
/** The inbound message as the adapter hands it on: the platform is the adapter, the reply target is kept. */
export declare function relayInboundMessage(record: RelayInboundRecord, buffer: string): InboundMessage;
/**
 * Read the connector's inbound buffer until the signal aborts. Each record goes to onMessage in order, and the cursor is
 * saved after it, so a restart resumes after the last handled record. The cursor names the buffer it counts in: when the
 * connector answers from another buffer (a new connector, or a reset one), the agent reads that buffer from its first record.
 */
export declare function runRelayInbound(options: RelayInboundOptions): Promise<void>;
/**
 * The adapter entry points, from the notification config and the enrolled secret. They are function declarations because
 * the adapter object lives in platforms/builtin.ts, which this module's import of the config module loads first.
 */
export declare function sendConfiguredRelay(payload: NotificationPayload): Promise<NotificationResult>;
export declare function startConfiguredRelay(onMessage: InboundHandler, signal: AbortSignal, log: (message: string) => void): Promise<void>;
export { readRelaySecret };
