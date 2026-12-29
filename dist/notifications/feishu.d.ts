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
/**
 * Send a text message to the chat. Returns the id of the new message. Feishu sends at most one message per `uuid`
 * within an hour, so a retry that carries the same uuid cannot post the message twice. The uuid is at most 50 characters.
 */
export declare function sendText(options: {
    domain: FeishuDomain;
    chatId: string;
    text: string;
    uuid?: string;
    token: string;
}): Promise<string | undefined>;
/**
 * Send a text message that starts with one `<at>` tag per mentioned user. Returns the id of the new message.
 */
export declare function sendTextWithMentions(options: {
    domain: FeishuDomain;
    chatId: string;
    text: string;
    mentions: Array<{
        openId: string;
        name: string;
    }>;
    uuid?: string;
    token: string;
}): Promise<string | undefined>;
/** Open IDs of every member of a group chat, following the pages until the last one. */
export declare function listChatMemberOpenIds(options: {
    domain: FeishuDomain;
    chatId: string;
    token: string;
}): Promise<string[]>;
/**
 * One message by id: how many mentions it holds, the open IDs of those that have one and the id of its sender (the app id
 * for a bot message). Undefined when the answer holds no message.
 */
export declare function readMessage(options: {
    domain: FeishuDomain;
    messageId: string;
    token: string;
}): Promise<{
    messageId: string;
    mentionCount: number;
    mentionOpenIds: string[];
    senderId?: string;
} | undefined>;
/** Reply in the thread of one message. Returns the id of the reply. */
export declare function replyText(options: {
    domain: FeishuDomain;
    parentMessageId: string;
    text: string;
    token: string;
    /** Idempotency key: Lark does not send a second message with the same key */
    uuid?: string;
}): Promise<string | undefined>;
/** Add an emoji reaction to one message. */
export declare function addReaction(options: {
    domain: FeishuDomain;
    messageId: string;
    emojiType: string;
    token: string;
}): Promise<void>;
/** Send an interactive card (a JSON object of the card schema) to the chat. Returns the id of the new message. */
export declare function sendCard(options: {
    domain: FeishuDomain;
    chatId: string;
    card: Record<string, unknown>;
    token: string;
}): Promise<string | undefined>;
/** Replace the content of one interactive card the bot sent. */
export declare function patchCard(options: {
    domain: FeishuDomain;
    messageId: string;
    card: Record<string, unknown>;
    token: string;
}): Promise<void>;
/** One reply of a document comment. The first reply is the comment itself. */
export interface DocCommentReply {
    reply_id: string;
    user_id?: string;
    create_time?: string;
    content?: {
        elements?: Array<{
            type?: string;
            text_run?: {
                text?: string;
            };
        }>;
    };
}
/** A comment of a cloud document (`GET /open-apis/drive/v1/files/:file_token/comments`). */
export interface DocComment {
    comment_id: string;
    user_id?: string;
    reply_list?: {
        replies?: DocCommentReply[];
    };
    /** True when the replies of the comment go past the first page; `page_token` reads the next one */
    has_more?: boolean;
    page_token?: string;
}
/**
 * All comments of one document, following the pages, and the replies of each comment past its first page.
 * `fileType` is the Drive type, for example "docx".
 */
export declare function listDocComments(options: {
    domain: FeishuDomain;
    token: string;
    fileToken: string;
    fileType: string;
}): Promise<DocComment[]>;
/** Adds a reply to a document comment. Returns the id of the reply when Lark gives one. */
export declare function replyDocComment(options: {
    domain: FeishuDomain;
    token: string;
    fileToken: string;
    fileType: string;
    commentId: string;
    text: string;
}): Promise<string | undefined>;
/** Create one record of a Base table (`POST /open-apis/bitable/v1/apps/:app_token/tables/:table_id/records`). */
export declare function createBaseRecord(options: {
    domain: FeishuDomain;
    token: string;
    appToken: string;
    tableId: string;
    fields: Record<string, string>;
}): Promise<string>;
/** Update one record of a Base table (`PUT .../records/:record_id`). */
export declare function updateBaseRecord(options: {
    domain: FeishuDomain;
    token: string;
    appToken: string;
    tableId: string;
    recordId: string;
    fields: Record<string, string>;
}): Promise<void>;
