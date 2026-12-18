/**
 * Weixin adapter over the iLink bot API. Inbound: a long-poll on getupdates; user text messages are delivered and
 * the context_token of each sender is kept. Outbound: sendmessage to each allowed user, with the context_token of
 * that user's last message when this process has seen one.
 * Protocol: @tencent-weixin/openclaw-weixin 2.4.10 (MIT, Tencent): dist/src/api/api.js (headers, getupdates,
 * sendmessage), dist/src/monitor/monitor.js (long-poll loop), dist/src/messaging/send.js (message body).
 * Settings come from the environment: OMC_WEIXIN_TOKEN (bot token), OMC_WEIXIN_BASE_URL (default
 * https://ilinkai.weixin.qq.com), OMC_WEIXIN_ALLOWED_USERS (recipients of notifications).
 * Bootstrap: set at least one user in OMC_WEIXIN_ALLOWED_USERS first. Sending fails without a recipient, so the
 * pairing code of an unknown sender cannot reach the owner until a recipient is set.
 */

import { randomBytes, randomUUID } from "node:crypto";
import type { InboundMessage } from "../inbound-router.js";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { PlatformAdapter } from "./registry.js";

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
/** Protocol version of the upstream plugin the requests follow. */
const CHANNEL_VERSION = "2.4.10";
/** iLink-App-ClientVersion for 2.4.10, encoded as 0x00MMNNPP. */
const CLIENT_VERSION = 132106;
const APP_ID = "bot";
const BOT_AGENT = "oh-my-claudecode/1";
const LONG_POLL_TIMEOUT_MS = 35_000;
const API_TIMEOUT_MS = 15_000;
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
const USER_MESSAGE = 1;
const BOT_MESSAGE = 2;
const ITEM_TEXT = 1;
const STATE_FINISH = 2;

export interface WeixinSettings {
  token: string;
  baseUrl: string;
  recipients: string[];
}

export function weixinSettings(env: NodeJS.ProcessEnv = process.env): WeixinSettings | null {
  const token = env.OMC_WEIXIN_TOKEN?.trim();
  if (!token) return null;
  const baseUrl = (env.OMC_WEIXIN_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const recipients = (env.OMC_WEIXIN_ALLOWED_USERS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return { token, baseUrl, recipients };
}

interface ItemRef {
  type?: number;
  text_item?: { text?: unknown };
}

interface WeixinMessage {
  message_type?: number;
  from_user_id?: unknown;
  message_id?: unknown;
  context_token?: unknown;
  item_list?: ItemRef[];
}

interface GetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
}

function requestHeaders(token: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64"),
    Authorization: `Bearer ${token}`,
    "iLink-App-Id": APP_ID,
    "iLink-App-ClientVersion": String(CLIENT_VERSION),
  };
}

function postApi(
  settings: WeixinSettings,
  endpoint: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<Response> {
  return fetchImpl(new URL(endpoint, `${settings.baseUrl}/`).toString(), {
    method: "POST",
    headers: requestHeaders(settings.token),
    body: JSON.stringify({ ...body, base_info: { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT } }),
    signal,
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function failure(error: string): NotificationResult {
  return { platform: "weixin", success: false, error };
}

/** Build a Weixin adapter; the context tokens live in the adapter, so the two halves share one instance. */
export function createWeixinAdapter(
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; sleep?: (ms: number, signal: AbortSignal) => Promise<void> } = {},
): PlatformAdapter {
  const env = (): NodeJS.ProcessEnv => options.env ?? process.env;
  const fetchImpl = (): typeof fetch => options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const contextTokens = new Map<string, string>();
  /** Cursor returned by the last getupdates; sent back so that only newer messages arrive. */
  let cursor = "";

  function deliver(message: WeixinMessage, onMessage: (inbound: InboundMessage) => void): void {
    if (message.message_type !== USER_MESSAGE || typeof message.from_user_id !== "string" || message.from_user_id === "") return;
    const sender = message.from_user_id;
    const text = (message.item_list ?? [])
      .filter((item) => item.type === ITEM_TEXT && typeof item.text_item?.text === "string")
      .map((item) => String(item.text_item?.text))
      .join("\n");
    if (text === "") return;
    if (typeof message.context_token === "string" && message.context_token !== "") {
      contextTokens.set(sender, message.context_token);
    }
    onMessage({
      platform: "weixin",
      chat: sender,
      senderId: sender,
      sender,
      messageId: message.message_id != null ? String(message.message_id) : `${sender}:${Date.now()}`,
      text,
    });
  }

  return {
    id: "weixin",
    async send(payload: NotificationPayload): Promise<NotificationResult> {
      const settings = weixinSettings(env());
      if (!settings) return failure("OMC_WEIXIN_TOKEN is not set");
      if (settings.recipients.length === 0) return failure("OMC_WEIXIN_ALLOWED_USERS lists no recipient");
      try {
        for (const recipient of settings.recipients) {
          const response = await postApi(
            settings,
            "ilink/bot/sendmessage",
            {
              msg: {
                from_user_id: "",
                to_user_id: recipient,
                client_id: randomUUID(),
                message_type: BOT_MESSAGE,
                message_state: STATE_FINISH,
                item_list: [{ type: ITEM_TEXT, text_item: { text: payload.message } }],
                context_token: contextTokens.get(recipient),
              },
            },
            fetchImpl(),
            AbortSignal.timeout(API_TIMEOUT_MS),
          );
          if (!response.ok) return failure(`Weixin send failed: HTTP ${response.status}`);
          const body = (await response.json().catch(() => ({}))) as { ret?: number; errmsg?: string };
          if (body.ret !== undefined && body.ret !== 0) {
            return failure(`Weixin send failed: ret ${body.ret} ${body.errmsg ?? ""}`.trim());
          }
        }
        return { platform: "weixin", success: true };
      } catch (error) {
        return failure(`Weixin send failed: ${String(error)}`);
      }
    },
    async startInbound(onMessage, signal, log) {
      const settings = weixinSettings(env());
      if (!settings) return;
      let failures = 0;
      while (!signal.aborted) {
        const poll = new AbortController();
        const onAbort = () => poll.abort();
        signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => poll.abort(), LONG_POLL_TIMEOUT_MS);
        try {
          const response = await postApi(
            settings,
            "ilink/bot/getupdates",
            { get_updates_buf: cursor },
            fetchImpl(),
            poll.signal,
          );
          if (response.status === 401 || response.status === 403) {
            log(`ERROR: Weixin getupdates stopped: HTTP ${response.status}`);
            return;
          }
          if (!response.ok) throw new Error(`getupdates HTTP ${response.status}`);
          const body = (await response.json()) as GetUpdatesResponse;
          if ((body.ret ?? 0) !== 0 || (body.errcode ?? 0) !== 0) {
            throw new Error(`getupdates ret ${body.ret} errcode ${body.errcode} ${body.errmsg ?? ""}`.trim());
          }
          failures = 0;
          if (body.get_updates_buf) cursor = body.get_updates_buf;
          for (const message of body.msgs ?? []) deliver(message, onMessage);
        } catch (error) {
          if (signal.aborted) return;
          // The client-side long-poll timeout is normal: poll again.
          if (poll.signal.aborted) continue;
          log(`WARN: Weixin getupdates failed: ${String(error)}`);
          await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        }
      }
    },
  };
}

export const weixinAdapter: PlatformAdapter = createWeixinAdapter();
