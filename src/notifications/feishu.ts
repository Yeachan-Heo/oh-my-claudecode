/**
 * Feishu / Lark IM API client used by the notification dispatcher and the reply listener.
 *
 * Endpoints: open.feishu.cn (domain "feishu") or open.larksuite.com (domain "lark").
 * Tenant tokens are cached per app until 300 seconds before the server's expiry.
 * Messages are read with start_time in seconds; create_time in the answers is in milliseconds.
 */

export type FeishuDomain = "feishu" | "lark";

const FEISHU_BASE_URL: Record<FeishuDomain, string> = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
};

/** Tokens are refreshed this many seconds before the server's expiry. */
const TOKEN_REFRESH_MARGIN_SEC = 300;
const REQUEST_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 50;

/** Error codes that mean the tenant access token is invalid or expired. */
const INVALID_TOKEN_CODES: ReadonlySet<number> = new Set([99991661, 99991663, 99991668]);

/** An error answer from the Feishu API (non-zero `code`, or an HTTP failure without a code). */
export class FeishuApiError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(`Feishu API error ${code}: ${message}`);
    this.name = "FeishuApiError";
    this.code = code;
  }

  get invalidToken(): boolean {
    return INVALID_TOKEN_CODES.has(this.code);
  }
}

/** A message from the chat history (`GET /open-apis/im/v1/messages`), as far as the reply listener reads it. */
export interface FeishuMessage {
  message_id: string;
  msg_type: string;
  /** Creation time in milliseconds, as a string. */
  create_time: string;
  chat_id: string;
  sender?: { id?: string; sender_type?: string };
  /** `content` is a JSON string; for text messages it holds `{ "text": "..." }`. */
  body?: { content?: string };
  /** Message this one replies to (set when the user replies to a bot message). */
  parent_id?: string;
  mentions?: unknown[];
}

interface FeishuEnvelope {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
}

interface TokenCacheEntry {
  token: string;
  /** Epoch milliseconds after which the token must not be used. */
  refreshAtMs: number;
}

const tokenCache = new Map<string, TokenCacheEntry>();

function tokenKey(appId: string, domain: FeishuDomain): string {
  return `${domain}:${appId}`;
}

/**
 * Tenant access token for the app, from the cache while it is fresh, otherwise from the token endpoint.
 * `now` is epoch milliseconds.
 */
export async function getTenantToken(options: {
  fetch: typeof fetch;
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
  now: number;
}): Promise<string> {
  const { fetch: fetchFn, appId, appSecret, domain, now } = options;
  const key = tokenKey(appId, domain);
  const cached = tokenCache.get(key);
  if (cached && now < cached.refreshAtMs) return cached.token;

  const response = await fetchFn(
    `${FEISHU_BASE_URL[domain]}/open-apis/auth/v3/tenant_access_token/internal`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  const body = (await response.json()) as FeishuEnvelope & {
    tenant_access_token?: string;
    expire?: number;
  };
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
export function invalidateTenantToken(appId: string, domain: FeishuDomain): void {
  tokenCache.delete(tokenKey(appId, domain));
}

/** @internal Exported for testing only. */
export function clearFeishuTokenCache(): void {
  tokenCache.clear();
}

async function callFeishu(url: string, init: RequestInit): Promise<FeishuEnvelope> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = (await response.json()) as FeishuEnvelope;
  if (!response.ok || body.code !== 0) {
    throw new FeishuApiError(body.code ?? response.status, body.msg ?? "request failed");
  }
  return body;
}

/**
 * One page of chat history, oldest first, from start_time (seconds). Pass the `pageToken` of the previous page
 * while `hasMore` is true.
 */
export async function listMessages(options: {
  domain: FeishuDomain;
  chatId: string;
  startTimeSec: number;
  pageToken?: string;
  token: string;
}): Promise<{ items: FeishuMessage[]; hasMore: boolean; pageToken?: string }> {
  const { domain, chatId, startTimeSec, pageToken, token } = options;
  const params = new URLSearchParams({
    container_id_type: "chat",
    container_id: chatId,
    start_time: String(startTimeSec),
    sort_type: "ByCreateTimeAsc",
    page_size: String(PAGE_SIZE),
  });
  if (pageToken) params.set("page_token", pageToken);

  const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages?${params}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = (body.data ?? {}) as { items?: FeishuMessage[]; has_more?: boolean; page_token?: string };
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
export async function sendText(options: {
  domain: FeishuDomain;
  chatId: string;
  text: string;
  uuid?: string;
  token: string;
}): Promise<string | undefined> {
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
  const messageId = (body.data as { message_id?: unknown } | undefined)?.message_id;
  return typeof messageId === "string" ? messageId : undefined;
}

/**
 * Send a text message that starts with one `<at>` tag per mentioned user. Returns the id of the new message.
 */
export async function sendTextWithMentions(options: {
  domain: FeishuDomain;
  chatId: string;
  text: string;
  mentions: Array<{ openId: string; name: string }>;
  uuid?: string;
  token: string;
}): Promise<string | undefined> {
  const { domain, chatId, text, mentions, uuid, token } = options;
  const tags = mentions.map((mention) => `<at user_id="${mention.openId}">${mention.name}</at>`);
  return sendText({ domain, chatId, text: [...tags, text].join(" "), uuid, token });
}

/** Open IDs of every member of a group chat, following the pages until the last one. */
export async function listChatMemberOpenIds(options: {
  domain: FeishuDomain;
  chatId: string;
  token: string;
}): Promise<string[]> {
  const { domain, chatId, token } = options;
  const openIds: string[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ member_id_type: "open_id", page_size: String(PAGE_SIZE) });
    if (pageToken) params.set("page_token", pageToken);
    const body = await callFeishu(
      `${FEISHU_BASE_URL[domain]}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?${params}`,
      { method: "GET", headers: { Authorization: `Bearer ${token}` } },
    );
    const data = (body.data ?? {}) as { items?: Array<{ member_id?: unknown }>; has_more?: boolean; page_token?: string };
    for (const item of data.items ?? []) {
      if (typeof item.member_id === "string") openIds.push(item.member_id);
    }
    pageToken = data.has_more === true ? data.page_token : undefined;
  } while (pageToken);
  return openIds;
}

/**
 * One message by id: how many mentions it holds, the open IDs of those that have one and the id of its sender (the app id
 * for a bot message). Undefined when the answer holds no message.
 */
export async function readMessage(options: {
  domain: FeishuDomain;
  messageId: string;
  token: string;
}): Promise<{ messageId: string; mentionCount: number; mentionOpenIds: string[]; senderId?: string } | undefined> {
  const { domain, messageId, token } = options;
  const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  const item = ((body.data ?? {}) as { items?: Array<{ message_id?: unknown; mentions?: unknown; sender?: { id?: unknown } }> }).items?.[0];
  if (!item || typeof item.message_id !== "string") return undefined;
  // Every mention counts, including one whose open ID is not readable: the caller compares the total.
  const mentions = Array.isArray(item.mentions) ? item.mentions : [];
  const senderId = typeof item.sender?.id === "string" ? item.sender.id : undefined;
  return {
    messageId: item.message_id,
    mentionCount: mentions.length,
    mentionOpenIds: mentions.map(mentionOpenId).filter((id): id is string => id !== undefined),
    senderId,
  };
}

/** Reply in the thread of one message. Returns the id of the reply. */
export async function replyText(options: {
  domain: FeishuDomain;
  parentMessageId: string;
  text: string;
  token: string;
  /** Idempotency key: Lark does not send a second message with the same key */
  uuid?: string;
}): Promise<string | undefined> {
  const { domain, parentMessageId, text, token, uuid } = options;
  const body = await callFeishu(
    `${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages/${encodeURIComponent(parentMessageId)}/reply`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ msg_type: "text", content: JSON.stringify({ text }), uuid }),
    },
  );
  const messageId = (body.data as { message_id?: unknown } | undefined)?.message_id;
  return typeof messageId === "string" ? messageId : undefined;
}

/** Add an emoji reaction to one message. */
export async function addReaction(options: {
  domain: FeishuDomain;
  messageId: string;
  emojiType: string;
  token: string;
}): Promise<void> {
  const { domain, messageId, emojiType, token } = options;
  await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
  });
}

/** Send an interactive card (a JSON object of the card schema) to the chat. Returns the id of the new message. */
export async function sendCard(options: {
  domain: FeishuDomain;
  chatId: string;
  card: Record<string, unknown>;
  token: string;
}): Promise<string | undefined> {
  const { domain, chatId, card, token } = options;
  const body = await callFeishu(`${FEISHU_BASE_URL[domain]}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) }),
  });
  const messageId = (body.data as { message_id?: unknown } | undefined)?.message_id;
  return typeof messageId === "string" ? messageId : undefined;
}

/** Replace the content of one interactive card the bot sent. */
export async function patchCard(options: {
  domain: FeishuDomain;
  messageId: string;
  card: Record<string, unknown>;
  token: string;
}): Promise<void> {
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
function mentionOpenId(mention: unknown): string | undefined {
  if (typeof mention !== "object" || mention === null) return undefined;
  const { id, id_type } = mention as { id?: unknown; id_type?: unknown };
  if (typeof id === "string") return id_type === "open_id" ? id : undefined;
  if (typeof id === "object" && id !== null) {
    const openId = (id as { open_id?: unknown }).open_id;
    return typeof openId === "string" ? openId : undefined;
  }
  return undefined;
}

/** One reply of a document comment. The first reply is the comment itself. */
export interface DocCommentReply {
  reply_id: string;
  user_id?: string;
  create_time?: string;
  content?: { elements?: Array<{ type?: string; text_run?: { text?: string } }> };
}

/** A comment of a cloud document (`GET /open-apis/drive/v1/files/:file_token/comments`). */
export interface DocComment {
  comment_id: string;
  user_id?: string;
  reply_list?: { replies?: DocCommentReply[] };
  /** True when the replies of the comment go past the first page; `page_token` reads the next one */
  has_more?: boolean;
  page_token?: string;
}

/**
 * All comments of one document, following the pages, and the replies of each comment past its first page.
 * `fileType` is the Drive type, for example "docx".
 */
export async function listDocComments(options: {
  domain: FeishuDomain;
  token: string;
  fileToken: string;
  fileType: string;
}): Promise<DocComment[]> {
  const { domain, token, fileToken, fileType } = options;
  const comments: DocComment[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ file_type: fileType, page_size: String(PAGE_SIZE) });
    if (pageToken) params.set("page_token", pageToken);
    const body = await callFeishu(
      `${FEISHU_BASE_URL[domain]}/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/comments?${params}`,
      { method: "GET", headers: { Authorization: `Bearer ${token}` } },
    );
    const data = (body.data ?? {}) as { items?: DocComment[]; has_more?: boolean; page_token?: string };
    comments.push(...(data.items ?? []));
    pageToken = data.has_more === true ? data.page_token : undefined;
  } while (pageToken);
  for (const comment of comments) {
    let replyPage = comment.has_more === true ? comment.page_token : undefined;
    const replies = ((comment.reply_list ??= {}).replies ??= []);
    while (replyPage !== undefined) {
      const params = new URLSearchParams({ file_type: fileType, page_size: String(PAGE_SIZE), page_token: replyPage });
      const body = await callFeishu(
        `${FEISHU_BASE_URL[domain]}/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/comments/${encodeURIComponent(comment.comment_id)}/replies?${params}`,
        { method: "GET", headers: { Authorization: `Bearer ${token}` } },
      );
      const data = (body.data ?? {}) as { items?: DocCommentReply[]; has_more?: boolean; page_token?: string };
      replies.push(...(data.items ?? []));
      replyPage = data.has_more === true ? data.page_token : undefined;
    }
  }
  return comments;
}

/** Adds a reply to a document comment. Returns the id of the reply when Lark gives one. */
export async function replyDocComment(options: {
  domain: FeishuDomain;
  token: string;
  fileToken: string;
  fileType: string;
  commentId: string;
  text: string;
}): Promise<string | undefined> {
  const { domain, token, fileToken, fileType, commentId, text } = options;
  const params = new URLSearchParams({ file_type: fileType });
  const body = await callFeishu(
    `${FEISHU_BASE_URL[domain]}/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/comments/${encodeURIComponent(commentId)}/replies?${params}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: { elements: [{ type: "text_run", text_run: { text } }] } }),
    },
  );
  const replyId = (body.data as { reply_id?: unknown } | undefined)?.reply_id;
  return typeof replyId === "string" ? replyId : undefined;
}

/** Create one record of a Base table (`POST /open-apis/bitable/v1/apps/:app_token/tables/:table_id/records`). */
export async function createBaseRecord(options: {
  domain: FeishuDomain;
  token: string;
  appToken: string;
  tableId: string;
  fields: Record<string, string>;
}): Promise<string> {
  const { domain, token, appToken, tableId, fields } = options;
  const body = await callFeishu(
    `${FEISHU_BASE_URL[domain]}/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields }),
    },
  );
  const recordId = (body.data as { record?: { record_id?: unknown } } | undefined)?.record?.record_id;
  if (typeof recordId !== "string") throw new FeishuApiError(0, "Base did not return the record id");
  return recordId;
}

/** Update one record of a Base table (`PUT .../records/:record_id`). */
export async function updateBaseRecord(options: {
  domain: FeishuDomain;
  token: string;
  appToken: string;
  tableId: string;
  recordId: string;
  fields: Record<string, string>;
}): Promise<void> {
  const { domain, token, appToken, tableId, recordId, fields } = options;
  await callFeishu(
    `${FEISHU_BASE_URL[domain]}/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields }),
    },
  );
}
