/**
 * Relay connector (`omc relay connector serve`). It runs where the platform accounts are: it holds the platform tokens,
 * sends the agent's notifications, and buffers the replies it reads from the platforms. It only makes outgoing
 * connections; the agent polls it under /relay with a bearer secret that enrollment issued once.
 *
 *   GET  /relay/capabilities                       supported operations
 *   POST /relay/enroll         {token}             one-time: returns {secret}; refused once a secret exists
 *   POST /relay/send           {platform, target, text, idempotency_key, buttons?}
 *   GET  /relay/inbound?after=<seq>&wait=<s>       buffered replies after a sequence number, with the buffer id
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sendDiscordBot, sendSlackBot, sendTelegram } from "../notifications/dispatcher.js";
import type {
  DiscordBotNotificationConfig,
  NotificationPayload,
  NotificationResult,
  SlackBotNotificationConfig,
  TelegramNotificationConfig,
} from "../notifications/types.js";
import { createInboundBuffer, type InboundBuffer } from "./inbound-buffer.js";
import { readRelaySecret, writeRelaySecret } from "./secret-file.js";
import { runPlatformSources, type WebSocketLike } from "./sources.js";

const SECRET_FILE = "connector-secret.json";

/** The connector's stored secret file under its state directory. */
export function connectorSecretFile(stateDir: string): string {
  return join(stateDir, SECRET_FILE);
}
const BUFFER_FILE = "inbound.jsonl";
const SOURCE_CURSOR_FILE = "source-cursors.json";
const MAX_JSON_BYTES = 64 * 1024;
const MAX_WAIT_SECONDS = 25;
const MAX_RECORDS_PER_READ = 100;
const IDEMPOTENCY_LIMIT = 1000;

export interface ConnectorPlatforms {
  telegram?: TelegramNotificationConfig;
  discord?: DiscordBotNotificationConfig;
  slack?: SlackBotNotificationConfig;
}

export interface ConnectorButton {
  text: string;
  data: string;
}

/** What the connector sends: the text, and the buttons when the platform supports them. */
export interface ConnectorMessage {
  text: string;
  buttons?: ConnectorButton[];
}

/** The platform senders. The defaults call the notification dispatcher with the connector's own tokens. */
export interface ConnectorSenders {
  telegram(config: TelegramNotificationConfig, message: ConnectorMessage): Promise<NotificationResult>;
  discord(config: DiscordBotNotificationConfig, message: ConnectorMessage): Promise<NotificationResult>;
  slack(config: SlackBotNotificationConfig, message: ConnectorMessage): Promise<NotificationResult>;
}

export interface RelayConnectorOptions {
  platforms: ConnectorPlatforms;
  /** Holds the connector secret and the inbound buffer; the files are created 0600. */
  stateDir: string;
  /** One-time token for the first enrollment; the agent gets the secret for it once. */
  enrollToken?: string;
  senders?: ConnectorSenders;
}

export interface RelayConnector {
  server: Server;
  buffer: InboundBuffer;
  listen(host: string, port: number): Promise<void>;
  /** Polls the platforms into the buffer until the signal aborts. */
  startSources(signal: AbortSignal, log: (message: string) => void): Promise<void>;
  stop(): Promise<void>;
}

const notice = (text: string): NotificationPayload =>
  ({ event: "session-idle", sessionId: "relay", message: text, timestamp: new Date().toISOString() }) as NotificationPayload;

function telegramMarkup(buttons: ConnectorButton[] | undefined): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined {
  if (!buttons || buttons.length === 0) return undefined;
  return { inline_keyboard: [buttons.map((button) => ({ text: button.text, callback_data: button.data }))] };
}

export const defaultConnectorSenders: ConnectorSenders = {
  telegram: (config, message) =>
    sendTelegram(config, notice(message.text), { replyMarkup: telegramMarkup(message.buttons) }),
  discord: (config, message) => sendDiscordBot(config, notice(message.text)),
  slack: (config, message) => sendSlackBot(config, notice(message.text)),
};

function safeEqual(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(`${JSON.stringify(body)}\n`);
}

/** Reads a JSON body of at most MAX_JSON_BYTES. Anything larger is refused with 413. */
function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        reject(new HttpError(413, "request body is too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      let value: unknown;
      try {
        value = size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      } catch {
        return reject(new HttpError(400, "request body is not JSON"));
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return reject(new HttpError(400, "request body is not a JSON object"));
      }
      resolve(value);
    });
    req.on("error", reject);
  });
}

/** Creates the connector: the HTTP surface, the secret, and the inbound buffer. Nothing listens until listen(). */
export async function createRelayConnector(options: RelayConnectorOptions): Promise<RelayConnector> {
  const senders = options.senders ?? defaultConnectorSenders;
  const { platforms, stateDir } = options;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const secretFile = connectorSecretFile(stateDir);
  const buffer = createInboundBuffer(join(stateDir, BUFFER_FILE));
  // A key maps to its send from the moment the request is taken, until the send fails. A retry that arrives while the first
  // send still runs waits for that send instead of sending again.
  const sends = new Map<string, Promise<NotificationResult>>();
  // A blank token is no token: enrollment stays closed rather than matching an empty presented token.
  let enrollToken = options.enrollToken?.trim() ? options.enrollToken : undefined;
  let secret = readRelaySecret(secretFile);

  const authorized = (req: IncomingMessage): boolean => {
    if (secret === undefined) return false;
    const header = req.headers.authorization ?? "";
    return header.startsWith("Bearer ") && safeEqual(header.slice("Bearer ".length), secret);
  };

  const supportedOps = (): string[] => (platforms.telegram?.enabled ? ["send", "buttons"] : ["send"]);

  /**
   * A send goes to the connector's own chat, or to the empty target that means it. A reply sent to any other chat would
   * never be read back, and without a configured chat no reply can be read back at all: both are refused before any send.
   */
  const ownChat = (platform: string, chat: string | undefined, target: string): void => {
    if (!chat) throw new HttpError(400, `${platform} channel is not set on this connector; a send needs its own chat`);
    if (target !== "" && target !== chat) {
      throw new HttpError(400, `target ${target} is not the ${platform} chat of this connector; replies there would not be read`);
    }
  };

  const dispatch = async (body: Record<string, unknown>): Promise<NotificationResult> => {
    const platform = String(body.platform ?? "");
    const target = typeof body.target === "string" ? body.target : "";
    const message: ConnectorMessage = {
      text: String(body.text ?? ""),
      buttons: Array.isArray(body.buttons) ? (body.buttons as ConnectorButton[]) : undefined,
    };
    if (platform === "telegram") {
      if (!platforms.telegram) throw new HttpError(400, "platform telegram is not configured on this connector");
      ownChat("telegram", platforms.telegram.chatId, target);
      return senders.telegram(platforms.telegram, message);
    }
    if (platform === "discord") {
      if (!platforms.discord) throw new HttpError(400, "platform discord is not configured on this connector");
      ownChat("discord", platforms.discord.channelId, target);
      return senders.discord(platforms.discord, message);
    }
    if (platform === "slack") {
      if (!platforms.slack) throw new HttpError(400, "platform slack is not configured on this connector");
      ownChat("slack", platforms.slack.channelId, target);
      return senders.slack(platforms.slack, message);
    }
    throw new HttpError(400, "unknown platform");
  };

  const handleSend = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJson(req)) as Record<string, unknown>;
    const key = typeof body.idempotency_key === "string" ? body.idempotency_key : "";
    if (key === "") throw new HttpError(400, "idempotency_key is required");
    let send = sends.get(key);
    if (send === undefined) {
      send = dispatch(body).then(
        (result) => {
          if (!result.success) sends.delete(key);
          return result;
        },
        (error: unknown) => {
          sends.delete(key);
          throw error;
        },
      );
      sends.set(key, send);
      if (sends.size > IDEMPOTENCY_LIMIT) sends.delete(sends.keys().next().value as string);
    }
    const result = await send;
    if (!result.success) return sendJson(res, 502, { success: false, error: result.error ?? "send failed" });
    return sendJson(res, 200, { success: true, message_id: result.messageId });
  };

  const handleInbound = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const after = Number(url.searchParams.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "after must be a sequence number");
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait") ?? 0), 0), MAX_WAIT_SECONDS);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    await buffer.waitAfter(after, wait * 1000, controller.signal);
    return sendJson(res, 200, { messages: buffer.after(after, MAX_RECORDS_PER_READ), buffer: buffer.id });
  };

  const handleEnroll = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJson(req)) as { token?: unknown };
    const presented = typeof body.token === "string" ? body.token : "";
    if (secret !== undefined || enrollToken === undefined || !safeEqual(presented, enrollToken)) {
      return sendJson(res, 403, { error: "enrollment refused" });
    }
    const issued = randomBytes(32).toString("hex");
    writeRelaySecret(secretFile, issued);
    secret = issued;
    enrollToken = undefined;
    return sendJson(res, 200, { secret: issued });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://connector.invalid");
    if (req.method === "POST" && url.pathname === "/relay/enroll") return handleEnroll(req, res);
    if (!url.pathname.startsWith("/relay/")) return sendJson(res, 404, { error: "not found" });
    if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && url.pathname === "/relay/capabilities") {
      return sendJson(res, 200, { supported_ops: supportedOps() });
    }
    if (req.method === "POST" && url.pathname === "/relay/send") return handleSend(req, res);
    if (req.method === "GET" && url.pathname === "/relay/inbound") return handleInbound(req, res, url);
    return sendJson(res, 404, { error: "not found" });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
      sendJson(res, 500, { error: "internal error" });
    });
  });

  return {
    server,
    buffer,
    startSources: (signal, log) =>
      runPlatformSources({
        telegram: platforms.telegram,
        discord: platforms.discord,
        slack: platforms.slack,
        buffer,
        cursorFile: join(stateDir, SOURCE_CURSOR_FILE),
        signal,
        log,
        WebSocketImpl: (globalThis as unknown as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket,
      }),
    listen: (host, port) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
