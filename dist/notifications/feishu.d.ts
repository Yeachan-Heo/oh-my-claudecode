/**
 * Feishu / Lark IM API client used by the notification dispatcher and the reply listener.
 *
 * Endpoints: open.feishu.cn (domain "feishu") or open.larksuite.com (domain "lark").
 * Tenant tokens are cached per app until 300 seconds before the server's expiry.
 * Messages are read with start_time in seconds; create_time in the answers is in milliseconds.
 */
export type FeishuDomain = "feishu" | "lark";
/** An error answer from the Feishu API (non-zero `code`, or an HTTP failure without a code). */
export declare class FeishuApiError extends Error {
    readonly code: number;
    constructor(code: number, message: string);
    get invalidToken(): boolean;
}
/** A message from the chat history (`GET /open-apis/im/v1/messages`), as far as the reply listener reads it. */
export interface FeishuMessage {
    message_id: string;
    msg_type: string;
    /** Creation time in milliseconds, as a string. */
    create_time: string;
    chat_id: string;
    sender?: {
        id?: string;
        sender_type?: string;
    };
    /** `content` is a JSON string; for text messages it holds `{ "text": "..." }`. */
    body?: {
        content?: string;
    };
    /** Message this one replies to (set when the user replies to a bot message). */
    parent_id?: string;
    mentions?: unknown[];
}
/**
 * Tenant access token for the app, from the cache while it is fresh, otherwise from the token endpoint.
 * `now` is epoch milliseconds.
 */
export declare function getTenantToken(options: {
    fetch: typeof fetch;
    appId: string;
    appSecret: string;
    domain: FeishuDomain;
    now: number;
}): Promise<string>;
/** Drop the cached token of an app, after Feishu reported it invalid. */
export declare function invalidateTenantToken(appId: string, domain: FeishuDomain): void;
/** @internal Exported for testing only. */
export declare function clearFeishuTokenCache(): void;
/**
 * One page of chat history, oldest first, from start_time (seconds). Pass the `pageToken` of the previous page
 * while `hasMore` is true.
 */
export declare function listMessages(options: {
    domain: FeishuDomain;
    chatId: string;
    startTimeSec: number;
    pageToken?: string;
    token: string;
}): Promise<{
    items: FeishuMessage[];
    hasMore: boolean;
    pageToken?: string;
}>;
/** Send a text message to the chat. Returns the id of the new message. */
export declare function sendText(options: {
    domain: FeishuDomain;
    chatId: string;
    text: string;
    token: string;
}): Promise<string | undefined>;
