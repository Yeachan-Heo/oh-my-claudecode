/**
 * Feishu / Lark IM API client used by the notification dispatcher and the reply listener.
 *
 * Endpoints: open.feishu.cn (domain "feishu") or open.larksuite.com (domain "lark").
 * Tenant tokens are cached per app until 300 seconds before the server's expiry.
 * Messages are read with start_time in seconds; create_time in the answers is in milliseconds.
 */
const FEISHU_BASE_URL = {
    feishu: "https://open.feishu.cn",
    lark: "https://open.larksuite.com",
};
/** Tokens are refreshed this many seconds before the server's expiry. */
const TOKEN_REFRESH_MARGIN_SEC = 300;
const REQUEST_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 50;
/** Error codes that mean the tenant access token is invalid or expired. */
const INVALID_TOKEN_CODES = new Set([99991661, 99991663, 99991668]);
/** An error answer from the Feishu API (non-zero `code`, or an HTTP failure without a code). */
export class FeishuApiError extends Error {
    code;
    constructor(code, message) {
        super(`Feishu API error ${code}: ${message}`);
        this.name = "FeishuApiError";
        this.code = code;
    }
    get invalidToken() {
        return INVALID_TOKEN_CODES.has(this.code);
    }
}
const tokenCache = new Map();
function tokenKey(appId, domain) {
    return `${domain}:${appId}`;
}
/**
 * Tenant access token for the app, from the cache while it is fresh, otherwise from the token endpoint.
 * `now` is epoch milliseconds.
 */
export async function getTenantToken(options) {
    const { fetch: fetchFn, appId, appSecret, domain, now } = options;
    const key = tokenKey(appId, domain);
    const cached = tokenCache.get(key);
    if (cached && now < cached.refreshAtMs)
        return cached.token;
    const response = await fetchFn(`${FEISHU_BASE_URL[domain]}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await response.json());
    if (!response.ok || body.code !== 0 || !body.tenant_access_token || typeof body.expire !== "number") {
        throw new FeishuApiError(body.code ?? response.status, body.msg ?? "tenant token request failed");
    }
    tokenCache.set(key, {
        token: body.tenant_access_token,
        refreshAtMs: now + (body.expire - TOKEN_REFRESH_MARGIN_SEC) * 1000,
    });
    return body.tenant_access_token;
}
/** Drop the cached token of an app, after Feishu reported it invalid. */
export function invalidateTenantToken(appId, domain) {
    tokenCache.delete(tokenKey(appId, domain));
}
/** @internal Exported for testing only. */
export function clearFeishuTokenCache() {
    tokenCache.clear();
}
async function callFeishu(url, init) {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const body = (await response.json());
    if (!response.ok || body.code !== 0) {
        throw new FeishuApiError(body.code ?? response.status, body.msg ?? "request failed");
    }
    return body;
}
/**
 * One page of chat history, oldest first, from start_time (seconds). Pass the `pageToken` of the previous page
 * while `hasMore` is true.
 */
export async function listMessages(options) {
    const { domain, chatId, startTimeSec, pageToken, token } = options;
    const params = new URLSearchParams({
        container_id_type: "chat",
        container_id: chatId,
        start_time: String(startTimeSec),
        sort_type: "ByCreateTimeAsc",
        page_size: String(PAGE_SIZE),
    });
    if (pageToken)
        params.set("page_token", pageToken);
    const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages?${params}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
    });
    const data = (body.data ?? {});
    return {
        items: data.items ?? [],
        hasMore: data.has_more === true,
        pageToken: data.page_token,
    };
}
/**
 * Send a text message to the chat. Returns the id of the new message. Feishu sends at most one message per `uuid`
 * within an hour, so a retry that carries the same uuid cannot post the message twice. The uuid is at most 50 characters.
 */
export async function sendText(options) {
    const { domain, chatId, text, uuid, token } = options;
    const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            receive_id: chatId,
            msg_type: "text",
            content: JSON.stringify({ text }),
            ...(uuid === undefined ? {} : { uuid }),
        }),
    });
    const messageId = body.data?.message_id;
    return typeof messageId === "string" ? messageId : undefined;
}
/**
 * Send a text message that starts with one `<at>` tag per mentioned user. Returns the id of the new message.
 */
export async function sendTextWithMentions(options) {
    const { domain, chatId, text, mentions, uuid, token } = options;
    const tags = mentions.map((mention) => `<at user_id="${mention.openId}">${mention.name}</at>`);
    return sendText({ domain, chatId, text: [...tags, text].join(" "), uuid, token });
}
/** Open IDs of every member of a group chat, following the pages until the last one. */
export async function listChatMemberOpenIds(options) {
    const { domain, chatId, token } = options;
    const openIds = [];
    let pageToken;
    do {
        const params = new URLSearchParams({ member_id_type: "open_id", page_size: String(PAGE_SIZE) });
        if (pageToken)
            params.set("page_token", pageToken);
        const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?${params}`, { method: "GET", headers: { Authorization: `Bearer ${token}` } });
        const data = (body.data ?? {});
        for (const item of data.items ?? []) {
            if (typeof item.member_id === "string")
                openIds.push(item.member_id);
        }
        pageToken = data.has_more === true ? data.page_token : undefined;
    } while (pageToken);
    return openIds;
}
/**
 * One message by id: how many mentions it holds, the open IDs of those that have one and the id of its sender (the app id
 * for a bot message). Undefined when the answer holds no message.
 */
export async function readMessage(options) {
    const { domain, messageId, token } = options;
    const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
    });
    const item = (body.data ?? {}).items?.[0];
    if (!item || typeof item.message_id !== "string")
        return undefined;
    // Every mention counts, including one whose open ID is not readable: the caller compares the total.
    const mentions = Array.isArray(item.mentions) ? item.mentions : [];
    const senderId = typeof item.sender?.id === "string" ? item.sender.id : undefined;
    return {
        messageId: item.message_id,
        mentionCount: mentions.length,
        mentionOpenIds: mentions.map(mentionOpenId).filter((id) => id !== undefined),
        senderId,
    };
}
/** Reply in the thread of one message. Returns the id of the reply. */
export async function replyText(options) {
    const { domain, parentMessageId, text, token, uuid } = options;
    const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages/${encodeURIComponent(parentMessageId)}/reply`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ msg_type: "text", content: JSON.stringify({ text }), uuid }),
    });
    const messageId = body.data?.message_id;
    return typeof messageId === "string" ? messageId : undefined;
}
/** Add an emoji reaction to one message. */
export async function addReaction(options) {
    const { domain, messageId, emojiType, token } = options;
    await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
    });
}
/** Send an interactive card (a JSON object of the card schema) to the chat. Returns the id of the new message. */
export async function sendCard(options) {
    const { domain, chatId, card, token } = options;
    const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) }),
    });
    const messageId = body.data?.message_id;
    return typeof messageId === "string" ? messageId : undefined;
}
/** Replace the content of one interactive card the bot sent. */
export async function patchCard(options) {
    const { domain, messageId, card, token } = options;
    await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ content: JSON.stringify(card) }),
    });
}
/**
 * The open ID of one mention. The message API gives `id` as a string with `id_type`; event payloads give an object
 * with `open_id`. Anything else yields undefined.
 */
function mentionOpenId(mention) {
    if (typeof mention !== "object" || mention === null)
        return undefined;
    const { id, id_type } = mention;
    if (typeof id === "string")
        return id_type === "open_id" ? id : undefined;
    if (typeof id === "object" && id !== null) {
        const openId = id.open_id;
        return typeof openId === "string" ? openId : undefined;
    }
    return undefined;
}
/**
 * All comments of one document, following the pages, and the replies of each comment past its first page.
 * `fileType` is the Drive type, for example "docx".
 */
export async function listDocComments(options) {
    const { domain, token, fileToken, fileType } = options;
    const comments = [];
    let pageToken;
    do {
        const params = new URLSearchParams({ file_type: fileType, page_size: String(PAGE_SIZE) });
        if (pageToken)
            params.set("page_token", pageToken);
        const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/comments?${params}`, { method: "GET", headers: { Authorization: `Bearer ${token}` } });
        const data = (body.data ?? {});
        comments.push(...(data.items ?? []));
        pageToken = data.has_more === true ? data.page_token : undefined;
    } while (pageToken);
    for (const comment of comments) {
        let replyPage = comment.has_more === true ? comment.page_token : undefined;
        const replies = ((comment.reply_list ??= {}).replies ??= []);
        while (replyPage !== undefined) {
            const params = new URLSearchParams({ file_type: fileType, page_size: String(PAGE_SIZE), page_token: replyPage });
            const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/comments/${encodeURIComponent(comment.comment_id)}/replies?${params}`, { method: "GET", headers: { Authorization: `Bearer ${token}` } });
            const data = (body.data ?? {});
            replies.push(...(data.items ?? []));
            replyPage = data.has_more === true ? data.page_token : undefined;
        }
    }
    return comments;
}
/** Adds a reply to a document comment. Returns the id of the reply when Lark gives one. */
export async function replyDocComment(options) {
    const { domain, token, fileToken, fileType, commentId, text } = options;
    const params = new URLSearchParams({ file_type: fileType });
    const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/comments/${encodeURIComponent(commentId)}/replies?${params}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ content: { elements: [{ type: "text_run", text_run: { text } }] } }),
    });
    const replyId = body.data?.reply_id;
    return typeof replyId === "string" ? replyId : undefined;
}
/** Create one record of a Base table (`POST /open-apis/bitable/v1/apps/:app_token/tables/:table_id/records`). */
export async function createBaseRecord(options) {
    const { domain, token, appToken, tableId, fields } = options;
    const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ fields }),
    });
    const recordId = body.data?.record?.record_id;
    if (typeof recordId !== "string")
        throw new FeishuApiError(0, "Base did not return the record id");
    return recordId;
}
/** Update one record of a Base table (`PUT .../records/:record_id`). */
export async function updateBaseRecord(options) {
    const { domain, token, appToken, tableId, recordId, fields } = options;
    await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ fields }),
    });
}
