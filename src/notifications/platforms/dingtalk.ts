/**
 * DingTalk adapter over Stream mode. Inbound: the gateway returns a WebSocket endpoint and ticket; robot text
 * messages arrive as CALLBACK frames on the bot topic and are acknowledged. Outbound: a reply is posted to the
 * sessionWebhook of the latest robot message from an allowed sender that this process received, with an access token
 * from gettoken. The target is held in memory by the process that receives the messages (the reply listener), so a
 * send from another process (a hook) has no target and fails.
 * Protocol: dingtalk-stream-sdk-nodejs (MIT), src/client.ts and src/constants.ts, and its example/index.ts.
 * Settings come from the environment: OMC_DINGTALK_CLIENT_ID (AppKey), OMC_DINGTALK_CLIENT_SECRET (AppSecret).
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

export const DINGTALK_ROBOT_TOPIC = "/v1.0/im/bot/messages/get";
const GATEWAY_URL = "https://api.dingtalk.com/v1.0/gateway/connections/open";
const TOKEN_URL = "https://oapi.dingtalk.com/gettoken";
/** Reconnect pauses in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
const USER_AGENT = "oh-my-claudecode";

export interface DingtalkSettings {
  clientId: string;
  clientSecret: string;
}

export function dingtalkSettings(env: NodeJS.ProcessEnv = process.env): DingtalkSettings | null {
  const clientId = env.OMC_DINGTALK_CLIENT_ID?.trim();
  const clientSecret = env.OMC_DINGTALK_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export type SocketConstructor = new (url: string) => SocketLike;

export interface DingtalkAdapterOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  webSocketImpl?: SocketConstructor;
  /** Waits between reconnects; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface ReplyTarget {
  url: string;
  expiresAt: number;
}

interface Frame {
  type?: unknown;
  headers?: { topic?: unknown; messageId?: unknown };
  data?: unknown;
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
  return { platform: "dingtalk", success: false, error };
}

async function fetchAccessToken(settings: DingtalkSettings, fetchImpl: typeof fetch): Promise<string> {
  const query = new URLSearchParams({ appkey: settings.clientId, appsecret: settings.clientSecret });
  const response = await fetchImpl(`${TOKEN_URL}?${query.toString()}`, { method: "GET" });
  const body = (await response.json().catch(() => ({}))) as { access_token?: unknown };
  if (!response.ok || typeof body.access_token !== "string") {
    throw new Error(`DingTalk gettoken failed: HTTP ${response.status}`);
  }
  return body.access_token;
}

/** Ask the gateway for a WebSocket endpoint; the robot topic is the only subscription. */
async function openStreamUrl(settings: DingtalkSettings, fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(GATEWAY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      ua: USER_AGENT,
      subscriptions: [{ type: "CALLBACK", topic: DINGTALK_ROBOT_TOPIC }],
    }),
  });
  const body = (await response.json().catch(() => ({}))) as { endpoint?: unknown; ticket?: unknown };
  if (!response.ok) throw new Error(`DingTalk gateway failed: HTTP ${response.status}`);
  if (typeof body.endpoint !== "string" || typeof body.ticket !== "string") {
    throw new Error("DingTalk gateway returned no endpoint or ticket");
  }
  const url = new URL(body.endpoint);
  url.searchParams.set("ticket", body.ticket);
  return url.toString();
}

function sendFrame(socket: SocketLike, messageId: string, data: unknown): void {
  socket.send(JSON.stringify({
    code: 200,
    headers: { contentType: "application/json", messageId },
    message: "OK",
    data: JSON.stringify(data),
  }));
}

/** Handle one server frame: keep-alive and disconnect frames, and robot messages. */
function handleFrame(
  socket: SocketLike,
  raw: string,
  onMessage: InboundHandler,
  setReplyTarget: (target: ReplyTarget, senderId: string) => void,
  log: (message: string) => void,
): void {
  let frame: Frame;
  try {
    frame = JSON.parse(raw) as Frame;
  } catch {
    return;
  }
  const topic = frame.headers?.topic;
  const messageId = typeof frame.headers?.messageId === "string" ? frame.headers.messageId : undefined;
  if (frame.type === "SYSTEM") {
    if (topic === "ping" || topic === "disconnect") {
      socket.send(JSON.stringify({ code: 200, headers: frame.headers, message: "OK", data: frame.data }));
    }
    if (topic === "disconnect") socket.close();
    return;
  }
  if (frame.type !== "CALLBACK" || topic !== DINGTALK_ROBOT_TOPIC || messageId === undefined) return;

  let robot: Record<string, unknown>;
  try {
    robot = JSON.parse(String(frame.data)) as Record<string, unknown>;
  } catch {
    log("WARN: DingTalk robot message is not JSON");
    sendFrame(socket, messageId, { response: {} });
    return;
  }
  const text = robot.msgtype === "text" ? (robot.text as { content?: unknown } | undefined)?.content : undefined;
  const senderId = typeof robot.senderStaffId === "string" ? robot.senderStaffId : "";
  const conversationId = typeof robot.conversationId === "string" ? robot.conversationId : "";
  if (typeof text === "string" && text !== "" && senderId !== "" && conversationId !== "") {
    // Only a one-to-one conversation becomes the reply target ("1" is a single chat): a group's webhook would post to all members.
    if (robot.conversationType === "1" && typeof robot.sessionWebhook === "string" && typeof robot.sessionWebhookExpiredTime === "number") {
      setReplyTarget({ url: robot.sessionWebhook, expiresAt: robot.sessionWebhookExpiredTime }, senderId);
    }
    onMessage({
      platform: "dingtalk",
      chat: conversationId,
      senderId,
      sender: typeof robot.senderNick === "string" && robot.senderNick !== "" ? robot.senderNick : senderId,
      messageId: typeof robot.msgId === "string" && robot.msgId !== "" ? robot.msgId : messageId,
      text,
    });
  }
  sendFrame(socket, messageId, { response: {} });
}

/** Hold one socket until it closes or the signal aborts. */
function runSocket(
  url: string,
  signal: AbortSignal,
  webSocketImpl: SocketConstructor,
  onMessage: InboundHandler,
  setReplyTarget: (target: ReplyTarget, senderId: string) => void,
  log: (message: string) => void,
  onOpen: () => void,
): Promise<void> {
  return new Promise((resolve) => {
    const socket = new webSocketImpl(url);
    const onAbort = () => socket.close();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.addEventListener("open", () => onOpen());
    socket.addEventListener("message", (event) => {
      handleFrame(socket, String(event.data), onMessage, setReplyTarget, log);
    });
    socket.addEventListener("error", () => log("WARN: DingTalk stream socket error"));
    socket.addEventListener("close", () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    if (signal.aborted) socket.close();
  });
}

/** Build a DingTalk adapter; its reply target lives in the adapter, so send and startInbound share one instance. */
export function createDingtalkAdapter(options: DingtalkAdapterOptions = {}): PlatformAdapter {
  let replyTarget: ReplyTarget | undefined;
  const env = (): NodeJS.ProcessEnv => options.env ?? process.env;
  const fetchImpl = (): typeof fetch => options.fetchImpl ?? fetch;
  const webSocketImpl = (): SocketConstructor => options.webSocketImpl ?? (globalThis.WebSocket as unknown as SocketConstructor);
  const sleep = options.sleep ?? delay;
  const setReplyTarget = (target: ReplyTarget) => {
    replyTarget = target;
  };

  return {
    id: "dingtalk",
    async send(payload: NotificationPayload): Promise<NotificationResult> {
      const settings = dingtalkSettings(env());
      if (!settings) return failure("OMC_DINGTALK_CLIENT_ID and OMC_DINGTALK_CLIENT_SECRET are not set");
      if (!replyTarget || replyTarget.expiresAt <= Date.now()) {
        return failure(
          "no DingTalk conversation has messaged this process with a live sessionWebhook; the reply listener holds it, so hook notifications cannot reach DingTalk",
        );
      }
      const target = replyTarget;
      try {
        const token = await fetchAccessToken(settings, fetchImpl());
        const response = await fetchImpl()(target.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-acs-dingtalk-access-token": token },
          body: JSON.stringify({ msgtype: "text", text: { content: payload.message } }),
        });
        if (!response.ok) return failure(`DingTalk send failed: HTTP ${response.status}`);
        const body = (await response.json().catch(() => ({}))) as { errcode?: unknown; errmsg?: unknown };
        if (typeof body.errcode === "number" && body.errcode !== 0) {
          return failure(`DingTalk send failed: errcode ${body.errcode} ${String(body.errmsg ?? "")}`);
        }
        return { platform: "dingtalk", success: true };
      } catch (error) {
        return failure(`DingTalk send failed: ${String(error)}`);
      }
    },
    async startInbound(onMessage, signal, log) {
      const settings = dingtalkSettings(env());
      if (!settings) return;
      // Loaded here, not at the top: inbound.ts imports the registry, which imports this module.
      if (typeof webSocketImpl() !== "function") {
        log("ERROR: DingTalk inbound needs a WebSocket global (Node 22 or later); inbound is not started");
        return;
      }
      const { senderAllowed } = await import("./inbound.js");
      // Only an allowed sender's conversation becomes the reply target, so notifications never reach a stranger.
      const setTarget = (target: ReplyTarget, senderId: string) => {
        if (senderAllowed("dingtalk", senderId, env())) setReplyTarget(target);
      };
      let failures = 0;
      while (!signal.aborted) {
        try {
          const url = await openStreamUrl(settings, fetchImpl());
          const connection = { opened: false };
          await runSocket(url, signal, webSocketImpl(), onMessage, setTarget, log, () => {
            connection.opened = true;
          });
          // A connection that opened was healthy: the next pause starts from the shortest again.
          if (connection.opened) failures = 0;
        } catch (error) {
          if (signal.aborted) return;
          log(`WARN: DingTalk stream connect failed: ${String(error)}`);
        }
        if (signal.aborted) return;
        await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
      }
    },
  };
}

export const dingtalkAdapter: PlatformAdapter = createDingtalkAdapter();
