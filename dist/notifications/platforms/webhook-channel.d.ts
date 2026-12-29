/**
 * Shared server for chat platforms that push events to us over HTTP. One route per platform: the route verifies the
 * request before its body is parsed, parses the verified body into inbound messages, and the server hands each new
 * message to the handler once. The answer is sent only after the handler has returned, so a handler that writes to the
 * durable queue makes the 200 mean "stored". A bad check gets 401 and nothing is parsed; a failing handler gets 500 so
 * the platform retries.
 */
import { type IncomingHttpHeaders } from "node:http";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler } from "./registry.js";
export interface WebhookRoute {
    readonly path: string;
    /** Serves GET /health on the channel's address with 200 and the text ok. */
    readonly health?: boolean;
    /** False answers a POST with 503 before the body is read: the platform is not set up to receive. */
    ready?(): boolean;
    /** Answers a GET on the route path, for platforms that check the webhook address when it is set up. */
    challenge?(query: URLSearchParams): {
        status: number;
        body: string;
    };
    /** Authenticity check on the raw request. Runs before the body is parsed. */
    verify(headers: IncomingHttpHeaders, body: string): boolean | Promise<boolean>;
    /** Inbound messages carried by a verified body. Throws on a malformed body. */
    parse(body: string): InboundMessage[] | Promise<InboundMessage[]>;
}
export interface WebhookChannelOptions {
    route: WebhookRoute;
    host: string;
    port: number;
    /** Sender gate: a message this returns false for is dropped before the handler. */
    allowed(message: InboundMessage): boolean;
    onMessage: InboundHandler;
    log: (message: string) => void;
}
export interface WebhookChannel {
    /** The bound port; differs from the option when the option is 0. */
    readonly port: number;
    close(): Promise<void>;
}
/** HMAC-SHA256 as lowercase hex, for platforms that sign with a shared secret. */
export declare function hmacSha256Hex(key: string, data: string): string;
/** Constant-time string equality; unequal lengths are not equal. */
export declare function safeEqual(left: string, right: string): boolean;
/** Serves one platform route until close() is called. The bound address is logged, never the secrets. */
export declare function startWebhookChannel(options: WebhookChannelOptions): Promise<WebhookChannel>;
/** Serves the route until the signal aborts, then closes the server. */
export declare function serveWebhookUntil(options: WebhookChannelOptions, signal: AbortSignal): Promise<void>;
