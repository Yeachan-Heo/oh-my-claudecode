/**
 * Shared server for chat platforms that push events to us over HTTP. One route per platform: the route verifies the
 * request before its body is parsed, parses the verified body into inbound messages, and the server hands each new
 * message to the handler once. The answer is sent only after the handler has returned, so a handler that writes to the
 * durable queue makes the 200 mean "stored". A bad check gets 401 and nothing is parsed; a body that does not parse
 * gets 400; a failing handler, or a verified body the route cannot store, gets 500 so the platform retries.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

const MAX_BODY_BYTES = 256 * 1024;
/** A message id is remembered this long, so a redelivered webhook is handled once. */
const DEDUP_TTL_MS = 20 * 60 * 1000;
const DEDUP_LIMIT = 5000;

/** Thrown by a route's parse when the verified body is valid but the server cannot keep it: the answer is 500, not 400. */
export class WebhookStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookStorageError";
  }
}

export interface WebhookRoute {
  readonly path: string;
  /** Serves GET /health on the channel's address with 200 and the text ok. */
  readonly health?: boolean;
  /** False answers a POST with 503 before the body is read: the platform is not set up to receive. */
  ready?(): boolean;
  /** Answers a GET on the route path, for platforms that check the webhook address when it is set up. */
  challenge?(query: URLSearchParams): { status: number; body: string };
  /** Authenticity check on the raw request. Runs before the body is parsed. */
  verify(headers: IncomingHttpHeaders, body: string): boolean | Promise<boolean>;
  /** Inbound messages carried by a verified body. Throws on a malformed body; throws WebhookStorageError when storage fails. */
  parse(body: string): InboundMessage[] | Promise<InboundMessage[]>;
}

export interface WebhookChannelOptions {
  route: WebhookRoute;
  host: string;
  port: number;
  /** Sender gate: a message this returns false for is dropped before the handler. */
  allowed(message: InboundMessage): boolean;
  /** Called with the sender id of each message the gate drops. Only pairing uses it: the message text goes nowhere. */
  refused?(senderId: string): void;
  onMessage: InboundHandler;
  log: (message: string) => void;
}

export interface WebhookChannel {
  /** The bound port; differs from the option when the option is 0. */
  readonly port: number;
  close(): Promise<void>;
}

/** HMAC-SHA256 as lowercase hex, for platforms that sign with a shared secret. */
export function hmacSha256Hex(key: string, data: string): string {
  return createHmac("sha256", key).update(data, "utf-8").digest("hex");
}

/**
 * The refused hook of a webhook adapter: a sender the gate refuses gets the adapter's pairing code, sent to its owner.
 * Fire and forget, so the webhook answer does not wait for the send; a failure is logged.
 */
export function pairRefusedSender(adapter: PlatformAdapter, log: (line: string) => void): (senderId: string) => void {
  return (senderId) => {
    // Loaded here, not imported: pairing.ts reaches this module through inbound.ts and the registry, so a static import is a cycle.
    import("./pairing.js")
      .then(({ requestPairing }) => requestPairing(adapter, senderId))
      .then((result) => {
        if (result?.success === false) log(`WARN: ${adapter.id} pairing send failed: ${result.error ?? "no reason given"}`);
      })
      .catch((error: unknown) => log(`WARN: ${adapter.id} pairing request failed: ${String(error)}`));
  };
}

/** Constant-time string equality; unequal lengths are not equal. */
export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf-8");
  const b = Buffer.from(right, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Remembers recent message keys, so a redelivered message reaches the handler once. */
class SeenKeys {
  private readonly seen = new Map<string, number>();

  isSeen(key: string, now: number): boolean {
    const seenAt = this.seen.get(key);
    return seenAt !== undefined && now - seenAt < DEDUP_TTL_MS;
  }

  /** Called only after the message is stored, so a message that failed to store is accepted again on redelivery. */
  markSeen(key: string, now: number): void {
    this.seen.delete(key);
    this.seen.set(key, now);
    while (this.seen.size > DEDUP_LIMIT) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }
}

function readBody(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    request.on("end", () => resolve(size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks).toString("utf-8")));
    request.on("error", reject);
  });
}

function respond(response: ServerResponse, status: number, body = ""): void {
  response.writeHead(status, { "Content-Type": "text/plain" });
  response.end(body);
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: WebhookChannelOptions,
  seen: SeenKeys,
): Promise<void> {
  const { route, allowed, refused, onMessage, log } = options;
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && route.health === true && url.pathname === "/health") return respond(response, 200, "ok");
  if (url.pathname !== route.path) return respond(response, 404);
  if (request.method === "GET" && route.challenge) {
    const answer = route.challenge(url.searchParams);
    return respond(response, answer.status, answer.body);
  }
  if (request.method !== "POST") return respond(response, 405);
  if (route.ready && !route.ready()) return respond(response, 503);
  const body = await readBody(request);
  if (body === undefined) return respond(response, 413);
  if (!(await route.verify(request.headers, body))) {
    log(`WARN: ${route.path} webhook rejected: authentication failed`);
    return respond(response, 401);
  }
  let messages: InboundMessage[];
  try {
    messages = await route.parse(body);
  } catch (error) {
    if (error instanceof WebhookStorageError) {
      log(`ERROR: ${route.path} ${error.message}`);
      return respond(response, 500);
    }
    return respond(response, 400);
  }
  const now = Date.now();
  for (const message of messages) {
    if (!allowed(message)) {
      log(`${message.platform} message from a sender outside the allow list ignored`);
      refused?.(message.senderId);
      continue;
    }
    const key = `${message.platform}:${message.messageId}`;
    if (seen.isSeen(key, now)) continue;
    try {
      onMessage(message);
    } catch (error) {
      log(`ERROR: ${route.path} message could not be handled: ${String(error)}`);
      return respond(response, 500);
    }
    seen.markSeen(key, now);
  }
  return respond(response, 200);
}

/** Serves one platform route until close() is called. The bound address is logged, never the secrets. */
export async function startWebhookChannel(options: WebhookChannelOptions): Promise<WebhookChannel> {
  const seen = new SeenKeys();
  const server = createServer((request, response) => {
    handle(request, response, options, seen).catch((error) => {
      options.log(`ERROR: ${options.route.path} webhook failed: ${String(error)}`);
      response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  options.log(`webhook ${options.route.path} listening on ${options.host}:${port}`);
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Serves the route until the signal aborts, then closes the server. */
export async function serveWebhookUntil(options: WebhookChannelOptions, signal: AbortSignal): Promise<void> {
  const channel = await startWebhookChannel(options);
  await new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  await channel.close();
}
