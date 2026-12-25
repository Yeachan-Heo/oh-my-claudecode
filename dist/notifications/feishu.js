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
 * One message by id: how many mentions it holds and the open IDs of those that have one. Undefined when the answer holds
 * no message.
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
    return {
        messageId: item.message_id,
        mentionCount: mentions.length,
        mentionOpenIds: mentions.map(mentionOpenId).filter((id) => id !== undefined),
    };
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
