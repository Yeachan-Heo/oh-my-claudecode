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

/** Send a text message to the chat. Returns the id of the new message. */
export async function sendText(options: {
  domain: FeishuDomain;
  chatId: string;
  text: string;
  token: string;
}): Promise<string | undefined> {
  const { domain, chatId, text, token } = options;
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
    }),
  });
  const messageId = (body.data as { message_id?: unknown } | undefined)?.message_id;
  return typeof messageId === "string" ? messageId : undefined;
}
