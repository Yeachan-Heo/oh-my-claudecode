/**
 * Nostr adapter for direct messages (NIP-04, kind 4). Inbound: a subscription to the kind-4 events tagged with the bot's
 * public key on each relay in OMC_NOSTR_RELAYS (comma-separated ws:// or wss:// URLs). An event is handled only when its id
 * and signature check out, the sender's key is allowed, and it decrypts. Outbound: an encrypted event to the recipient
 * OMC_NOSTR_HOME_CHANNEL (x-only public key, hex), signed and published to every relay; the send succeeds when one relay
 * answers OK. Settings: OMC_NOSTR_PRIVATE_KEY (32-byte hex secret key), OMC_NOSTR_RELAYS, OMC_NOSTR_HOME_CHANNEL.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { type WsOptions } from "./ws-client.js";
import { type NostrEvent } from "./nostr-crypto.js";
export interface NostrSettings {
    secretKey?: Buffer;
    relays: string[];
    homeChannel?: string;
}
export declare function nostrSettings(env?: NodeJS.ProcessEnv): NostrSettings;
/** The inbound message of one relay frame, or null when the frame is not a valid direct message to this key. */
export declare function nostrInbound(frame: string, ownPublicKey: string, secretKey: Buffer): {
    event: NostrEvent;
    message: InboundMessage;
} | null;
export interface NostrInboundOptions {
    settings: NostrSettings & {
        secretKey: Buffer;
        relays: string[];
    };
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    senderAllowed: (senderId: string) => boolean;
    connect?: WsOptions["connect"];
}
/** Holds one subscription per relay until the signal aborts; a closed relay connection is reopened after RETRY_MS. */
export declare function runNostrInbound(options: NostrInboundOptions): Promise<void>;
/** Publishes one encrypted direct message to every relay; succeeds when a relay answers OK for it. */
export declare function sendNostr(payload: NotificationPayload, env?: NodeJS.ProcessEnv, connect?: WsOptions["connect"]): Promise<NotificationResult>;
export declare const nostrAdapter: PlatformAdapter;
