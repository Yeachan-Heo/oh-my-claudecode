/**
 * DingTalk adapter over Stream mode. Inbound: the gateway returns a WebSocket endpoint and ticket; robot text
 * messages arrive as CALLBACK frames on the bot topic and are acknowledged. Outbound: a reply is posted to the
 * sessionWebhook of the latest one-to-one robot message from an allowed sender, with an access token from gettoken.
 * The reply listener writes that target, with its expiry, to the owner-only global state file; a send from another
 * process (a hook) reads it there.
 * Protocol: dingtalk-stream-sdk-nodejs (MIT), src/client.ts and src/constants.ts, and its example/index.ts.
 * Settings come from the environment: OMC_DINGTALK_CLIENT_ID (AppKey), OMC_DINGTALK_CLIENT_SECRET (AppSecret).
 */

import { existsSync, readFileSync } from "node:fs";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { writeSecureJson } from "./secure-json.js";

export const DINGTALK_ROBOT_TOPIC = "/v1.0/im/bot/messages/get";
const GATEWAY_URL = "https://api.dingtalk.com/v1.0/gateway/connections/open";
const TOKEN_URL = "https://oapi.dingtalk.com/gettoken";
/** Reconnect pauses in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
const USER_AGENT = "oh-my-claudecode";
/** A send gives up after this long, as the other adapters' sends do. */
const SEND_TIMEOUT_MS = 10_000;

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
  /** The sender whose conversation this is; a send checks the allow list for it again. */
  senderId: string;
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

function dingtalkStatePath(): string {
  return getGlobalOmcStatePath("notify", "dingtalk-state.json");
}

/** The reply target the reply listener last wrote; a missing, broken or sender-less file has none. */
function readReplyTarget(file: string): ReplyTarget | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const target = (JSON.parse(readFileSync(file, "utf-8")) as { replyTarget?: Partial<ReplyTarget> | null }).replyTarget;
    if (
      typeof target?.url === "string" &&
      typeof target.expiresAt === "number" &&
      typeof target.senderId === "string" &&
      target.senderId !== ""
    ) {
      return { url: target.url, expiresAt: target.expiresAt, senderId: target.senderId };
    }
  } catch {
    // A broken file has no target.
  }
  return undefined;
}

async function fetchAccessToken(settings: DingtalkSettings, fetchImpl: typeof fetch): Promise<string> {
  const query = new URLSearchParams({ appkey: settings.clientId, appsecret: settings.clientSecret });
  const response = await fetchImpl(`${TOKEN_URL}?${query.toString()}`, { method: "GET", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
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
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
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
  setReplyTarget: (target: ReplyTarget) => void,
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
      setReplyTarget({ url: robot.sessionWebhook, expiresAt: robot.sessionWebhookExpiredTime, senderId });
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
  setReplyTarget: (target: ReplyTarget) => void,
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

/** Build a DingTalk adapter. Its reply target lives in the state file, so send and startInbound may be separate instances. */
export function createDingtalkAdapter(options: DingtalkAdapterOptions = {}): PlatformAdapter {
  const env = (): NodeJS.ProcessEnv => options.env ?? process.env;
  const fetchImpl = (): typeof fetch => options.fetchImpl ?? fetch;
  const webSocketImpl = (): SocketConstructor => options.webSocketImpl ?? (globalThis.WebSocket as unknown as SocketConstructor);
  const sleep = options.sleep ?? delay;

  return {
    id: "dingtalk",
    async send(payload: NotificationPayload): Promise<NotificationResult> {
      const settings = dingtalkSettings(env());
      if (!settings) return failure("OMC_DINGTALK_CLIENT_ID and OMC_DINGTALK_CLIENT_SECRET are not set");
      const target = readReplyTarget(dingtalkStatePath());
      // The sender may have been removed from the allow list since the target was written.
      const { senderAllowed } = await import("./inbound.js");
      if (!target || target.expiresAt <= Date.now() || !senderAllowed("dingtalk", target.senderId, env())) {
        return failure("no DingTalk conversation from an allowed sender has a live sessionWebhook; such a sender must message the robot first");
      }
      try {
        const token = await fetchAccessToken(settings, fetchImpl());
        const response = await fetchImpl()(target.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-acs-dingtalk-access-token": token },
          body: JSON.stringify({ msgtype: "text", text: { content: payload.message } }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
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
      if ((env().OMC_DINGTALK_ALLOWED_USERS ?? "").trim() === "") {
        log("WARN: OMC_DINGTALK_ALLOWED_USERS is empty: a pairing code goes to the latest conversation of an allowed sender, so list the owner's staffId there");
      }
      // Loaded here, not at the top: inbound.ts imports the registry, which imports this module.
      if (typeof webSocketImpl() !== "function") {
        log("ERROR: DingTalk inbound needs a WebSocket global (Node 22 or later); inbound is not started");
        return;
      }
      const { senderAllowed } = await import("./inbound.js");
      // Only an allowed sender's conversation becomes the reply target, so notifications never reach a stranger.
      const setTarget = (target: ReplyTarget) => {
        if (!senderAllowed("dingtalk", target.senderId, env())) return;
        try {
          writeSecureJson(dingtalkStatePath(), { replyTarget: target });
        } catch (error) {
          log(`WARN: DingTalk could not save the reply target: ${String(error)}`);
        }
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
