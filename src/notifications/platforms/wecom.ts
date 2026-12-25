/**
 * WeCom adapter for a self-built app. Inbound: WeCom posts encrypted XML to the callback URL; the URL is verified
 * with a GET, then each POST is checked by signature, decrypted and delivered when it is a text message. Outbound:
 * text is sent with message/send to the allowed users, with an access_token from gettoken.
 * Protocol: developer.work.weixin.qq.com (callback configuration; message/send; gettoken). The signature and AES
 * scheme is ported from WecomCrypto in @wecom/aibot-node-sdk (MIT), src/wecom-crypto/index.ts.
 * Settings come from the environment: OMC_WECOM_CORP_ID, OMC_WECOM_AGENT_ID, OMC_WECOM_SECRET (send),
 * OMC_WECOM_TOKEN, OMC_WECOM_ENCODING_AES_KEY, OMC_WECOM_PORT and OMC_WECOM_HOST (callback listener, bound to
 * 127.0.0.1 by default), and OMC_WECOM_ALLOWED_USERS (recipients of notifications).
 * Bootstrap: set at least one user in OMC_WECOM_ALLOWED_USERS first. Sending fails without a recipient, so the
 * pairing code of an unknown sender cannot reach the owner until a recipient is set.
 */

import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

const QYAPI = "https://qyapi.weixin.qq.com/cgi-bin";
/** message/send accepts at most 2048 bytes of text per message; longer text is split. */
export const WECOM_TEXT_LIMIT_BYTES = 2048;
/** Refresh the access token this long before it expires, in milliseconds. */
/** One deadline for a whole send: the token request and every part share it, within the dispatcher's 15 s budget. */
const SEND_TIMEOUT_MS = 10_000;
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const PKCS7_BLOCK = 32;
const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_HOST = "127.0.0.1";
/** A POST whose timestamp is further than this from the local clock, either way, is refused: no replay of a capture. */
const MAX_CALLBACK_SKEW_MS = 5 * 60 * 1000;

export interface WecomSettings {
  corpId: string;
  agentId: string;
  secret: string;
  recipients: string[];
  token?: string;
  encodingAESKey?: string;
  host: string;
  port?: number;
}

export function wecomSettings(env: NodeJS.ProcessEnv = process.env): WecomSettings | null {
  const corpId = env.OMC_WECOM_CORP_ID?.trim();
  const agentId = env.OMC_WECOM_AGENT_ID?.trim();
  const secret = env.OMC_WECOM_SECRET?.trim();
  if (!corpId || !agentId || !secret) return null;
  const recipients = (env.OMC_WECOM_ALLOWED_USERS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  const port = Number(env.OMC_WECOM_PORT?.trim());
  return {
    corpId,
    agentId,
    secret,
    recipients,
    token: env.OMC_WECOM_TOKEN?.trim() || undefined,
    encodingAESKey: env.OMC_WECOM_ENCODING_AES_KEY?.trim() || undefined,
    host: env.OMC_WECOM_HOST?.trim() || DEFAULT_HOST,
    port: Number.isInteger(port) && port > 0 ? port : undefined,
  };
}

/** Signature and AES-256-CBC for WeCom callbacks; the receiveId is the corp id of a self-built app. */
export class WecomCrypto {
  private readonly token: string;
  private readonly receiveId: string;
  private readonly aesKey: Buffer;
  private readonly iv: Buffer;

  constructor(token: string, encodingAESKey: string, receiveId: string) {
    this.token = token;
    this.receiveId = receiveId;
    const trimmed = encodingAESKey.trim();
    this.aesKey = Buffer.from(trimmed.endsWith("=") ? trimmed : `${trimmed}=`, "base64");
    if (this.aesKey.length !== 32) throw new Error("EncodingAESKey must decode to 32 bytes");
    this.iv = this.aesKey.subarray(0, 16);
  }

  /** SHA-1 over the sorted concatenation of token, timestamp, nonce and the encrypted text. */
  signature(timestamp: string, nonce: string, encrypt: string): string {
    return createHash("sha1").update([this.token, timestamp, nonce, encrypt].sort().join("")).digest("hex");
  }

  verify(signature: string, timestamp: string, nonce: string, encrypt: string): boolean {
    const given = Buffer.from(signature, "utf-8");
    const expected = Buffer.from(this.signature(timestamp, nonce, encrypt), "utf-8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Decrypt to the message text. Layout: 16 random bytes, 4-byte big-endian length, message, receiveId. */
  decrypt(encrypt: string): string {
    const decipher = createDecipheriv("aes-256-cbc", this.aesKey, this.iv);
    decipher.setAutoPadding(false);
    const padded = Buffer.concat([decipher.update(Buffer.from(encrypt, "base64")), decipher.final()]);
    const plain = unpad(padded);
    if (plain.length < 20) throw new Error("decrypted payload is too short");
    const length = plain.readUInt32BE(16);
    if (20 + length > plain.length) throw new Error("decrypted message length is out of range");
    const trailing = plain.subarray(20 + length).toString("utf8");
    if (trailing !== this.receiveId) throw new Error("decrypted receiveId does not match the corp id");
    return plain.subarray(20, 20 + length).toString("utf8");
  }
}

function unpad(buffer: Buffer): Buffer {
  if (buffer.length === 0) throw new Error("invalid PKCS#7 padding");
  const pad = buffer[buffer.length - 1];
  if (pad < 1 || pad > PKCS7_BLOCK || pad > buffer.length) {
    throw new Error("invalid PKCS#7 padding");
  }
  return buffer.subarray(0, buffer.length - pad);
}

export interface WecomRequest {
  method: string;
  query: URLSearchParams;
  body: string;
}

export interface WecomResponse {
  status: number;
  body: string;
}

/** WeCom timestamps are Unix seconds. A non-numeric value is not fresh. */
function isFreshTimestamp(timestamp: string, nowMs: number): boolean {
  const seconds = Number(timestamp);
  return Number.isFinite(seconds) && Math.abs(nowMs - seconds * 1000) <= MAX_CALLBACK_SKEW_MS;
}

function xmlField(xml: string, name: string): string | undefined {
  const cdata = new RegExp(`<${name}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${name}>`).exec(xml);
  if (cdata) return cdata[1];
  const plain = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return plain?.[1];
}

/**
 * Answer one callback request. A GET verifies the URL with the decrypted echostr; a POST is decrypted and, when it is
 * a text message, delivered to onMessage. Pure: no sockets, so tests call it directly.
 */
export function handleWecomCallback(
  request: WecomRequest,
  crypto: WecomCrypto,
  onMessage: InboundHandler,
  log: (message: string) => void,
): WecomResponse {
  const timestamp = request.query.get("timestamp") ?? "";
  const nonce = request.query.get("nonce") ?? "";
  const sig = request.query.get("msg_signature") ?? "";
  if (request.method === "GET") {
    const echostr = request.query.get("echostr") ?? "";
    if (!timestamp || !nonce || !sig || !echostr) return { status: 400, body: "" };
    if (!crypto.verify(sig, timestamp, nonce, echostr)) return { status: 403, body: "" };
    try {
      return { status: 200, body: crypto.decrypt(echostr) };
    } catch {
      return { status: 400, body: "" };
    }
  }
  if (request.method !== "POST") return { status: 405, body: "" };

  const encrypt = xmlField(request.body, "Encrypt");
  if (!encrypt || !timestamp || !nonce || !sig) return { status: 400, body: "" };
  if (!crypto.verify(sig, timestamp, nonce, encrypt)) return { status: 403, body: "" };
  if (!isFreshTimestamp(timestamp, Date.now())) return { status: 403, body: "" };
  let plain: string;
  try {
    plain = crypto.decrypt(encrypt);
  } catch (error) {
    log(`WARN: WeCom callback decrypt failed: ${String(error)}`);
    return { status: 400, body: "" };
  }
  const msgType = xmlField(plain, "MsgType");
  const from = xmlField(plain, "FromUserName");
  const content = xmlField(plain, "Content");
  if (msgType === "text" && from && content) {
    const message: InboundMessage = {
      platform: "wecom",
      chat: from,
      senderId: from,
      sender: from,
      messageId: xmlField(plain, "MsgId") || `${from}:${xmlField(plain, "CreateTime") ?? Date.now()}`,
      text: content,
    };
    onMessage(message);
  }
  return { status: 200, body: "" };
}

/** Split text into pieces of at most maxBytes UTF-8 bytes, never inside a character. */
export function splitUtf8(text: string, maxBytes: number): string[] {
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (size + bytes > maxBytes && current !== "") {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += character;
    size += bytes;
  }
  parts.push(current);
  return parts;
}

function readBody(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        request.destroy();
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", () => resolve(undefined));
  });
}

function listen(server: Server, host: string, port: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      signal.addEventListener("abort", () => server.close(() => resolve()), { once: true });
      if (signal.aborted) server.close(() => resolve());
    });
  });
}

/** Build a WeCom adapter; the token cache lives in the adapter, so the two halves share one instance. */
export function createWecomAdapter(options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {}): PlatformAdapter {
  const env = (): NodeJS.ProcessEnv => options.env ?? process.env;
  const fetchImpl = (): typeof fetch => options.fetchImpl ?? fetch;
  let cachedToken: { key: string; token: string; expiresAt: number } | undefined;

  async function accessToken(settings: WecomSettings, signal: AbortSignal): Promise<string> {
    const key = `${settings.corpId}:${settings.secret}`;
    if (cachedToken && cachedToken.key === key && cachedToken.expiresAt > Date.now()) return cachedToken.token;
    const query = new URLSearchParams({ corpid: settings.corpId, corpsecret: settings.secret });
    const response = await fetchImpl()(`${QYAPI}/gettoken?${query.toString()}`, { method: "GET", signal });
    const body = (await response.json().catch(() => ({}))) as { errcode?: number; access_token?: string; expires_in?: number };
    if (!response.ok || body.errcode !== 0 || typeof body.access_token !== "string") {
      throw new Error(`WeCom gettoken failed: errcode ${String(body.errcode)}`);
    }
    const lifetime = typeof body.expires_in === "number" ? body.expires_in * 1000 : 0;
    cachedToken = { key, token: body.access_token, expiresAt: Date.now() + Math.max(0, lifetime - TOKEN_MARGIN_MS) };
    return body.access_token;
  }

  return {
    id: "wecom",
    async send(payload: NotificationPayload): Promise<NotificationResult> {
      const settings = wecomSettings(env());
      if (!settings) return { platform: "wecom", success: false, error: "OMC_WECOM_CORP_ID, OMC_WECOM_AGENT_ID and OMC_WECOM_SECRET are not set" };
      if (settings.recipients.length === 0) {
        return { platform: "wecom", success: false, error: "OMC_WECOM_ALLOWED_USERS lists no recipient" };
      }
      try {
        const deadline = AbortSignal.timeout(SEND_TIMEOUT_MS);
        const token = await accessToken(settings, deadline);
        const url = `${QYAPI}/message/send?access_token=${encodeURIComponent(token)}`;
        for (const part of splitUtf8(payload.message, WECOM_TEXT_LIMIT_BYTES)) {
          const response = await fetchImpl()(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              touser: settings.recipients.join("|"),
              msgtype: "text",
              agentid: Number(settings.agentId),
              text: { content: part },
              safe: 0,
            }),
            signal: deadline,
          });
          const body = (await response.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
          if (!response.ok || body.errcode !== 0) {
            // WeCom refused the token itself: the next send fetches a new one instead of reusing it until it expires.
            if (body.errcode === 40014 || body.errcode === 42001) cachedToken = undefined;
            return { platform: "wecom", success: false, error: `WeCom send failed: errcode ${String(body.errcode)} ${body.errmsg ?? ""}`.trim() };
          }
        }
        return { platform: "wecom", success: true };
      } catch (error) {
        return { platform: "wecom", success: false, error: `WeCom send failed: ${String(error)}` };
      }
    },
    async startInbound(onMessage, signal, log) {
      const settings = wecomSettings(env());
      if (!settings) return;
      if (!settings.token || !settings.encodingAESKey || settings.port === undefined) {
        log("WARN: WeCom callback not started: OMC_WECOM_TOKEN, OMC_WECOM_ENCODING_AES_KEY and OMC_WECOM_PORT are required");
        return;
      }
      const crypto = new WecomCrypto(settings.token, settings.encodingAESKey, settings.corpId);
      const server = createServer((request, response) => {
        void readBody(request)
          .then((body) => {
            if (body === undefined) {
              response.writeHead(413).end();
              return;
            }
            let query: URLSearchParams;
            try {
              query = new URL(request.url ?? "/", "http://callback.invalid").searchParams;
            } catch (error) {
              // An unparsable request target must not reject the promise: the listener shares the daemon process.
              log(`WARN: WeCom callback request rejected: ${String(error)}`);
              response.writeHead(400).end();
              return;
            }
            // Outside the target check: a handler error is not a bad request, so it reaches the catch below.
            const result = handleWecomCallback({ method: request.method ?? "", query, body }, crypto, onMessage, log);
            response.writeHead(result.status, { "Content-Type": "text/plain; charset=utf-8" }).end(result.body);
          })
          .catch((error) => {
            log(`WARN: WeCom callback request failed: ${String(error)}`);
            response.destroy();
          });
      });
      try {
        await listen(server, settings.host, settings.port, signal);
      } catch (error) {
        log(`ERROR: WeCom callback listener failed: ${String(error)}`);
      }
    },
  };
}

export const wecomAdapter: PlatformAdapter = createWecomAdapter();
