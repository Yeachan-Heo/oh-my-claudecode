/**
 * SimpleX Chat adapter: a WebSocket to a simplex-chat daemon started with `simplex-chat -p 5225`. Inbound messages
 * come from the daemon's events; outbound messages are `/_send` commands to contacts. Settings come from the
 * environment: OMC_SIMPLEX_ALLOWED_USERS (numeric contactIds; the sender list and the send targets),
 * OMC_SIMPLEX_GROUP_ALLOWED (group ids or `*`; groups are ignored without it) and OMC_SIMPLEX_FILES_FOLDER (the
 * daemon's --files-folder, where received files are reported relative to). Protocol shapes follow
 * plugins/platforms/simplex/adapter.py in hermes-agent (MIT).
 * Bootstrap: set at least one contactId in OMC_SIMPLEX_ALLOWED_USERS first. Sending fails without a contact, so the
 * pairing code of an unknown sender cannot reach the owner until a contact is set.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export interface SimplexSettings {
    /** The daemon's --files-folder: received files are reported relative to it. */
    filesFolder: string | undefined;
    /** Group ids from OMC_SIMPLEX_GROUP_ALLOWED, or `*` for any group. Empty ignores every group. */
    groupAllowed: readonly string[];
}
export declare function simplexSettings(env?: NodeJS.ProcessEnv): SimplexSettings;
/**
 * The daemon reports a received file relative to its --files-folder. A path that leaves that folder is refused;
 * without the folder only an absolute path can be opened.
 */
export declare function simplexFilePath(reported: string, filesFolder: string | undefined): string | undefined;
export interface SimplexInboundOptions {
    settings: SimplexSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    /** Sender gate for file downloads; defaults to the platform's sender list. */
    allowed?: (senderId: string) => boolean;
    /** Waits between reconnects; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/** Keep one connection to the daemon open until the signal aborts, reconnecting with a backoff after a failure. */
export declare function runSimplexInbound(options: SimplexInboundOptions): Promise<void>;
/**
 * Send the text to each numeric contactId in OMC_SIMPLEX_ALLOWED_USERS; stops at the first failed send. The whole send
 * shares SEND_TIMEOUT_MS. The messageId is the first contact's item, in the form an inbound reply quotes.
 */
export declare function sendSimplex(payload: NotificationPayload, env?: NodeJS.ProcessEnv): Promise<NotificationResult>;
export declare const simplexAdapter: PlatformAdapter;
