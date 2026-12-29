/**
 * Shared server for chat platforms that push events to us over HTTP. One route per platform: the route verifies the
 * request before its body is parsed, parses the verified body into inbound messages, and the server hands each new
 * message to the handler once. The answer is sent only after the handler has returned, so a handler that writes to the
 * durable queue makes the 200 mean "stored". A bad check gets 401 and nothing is parsed; a failing handler gets 500 so
 * the platform retries.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
const MAX_BODY_BYTES = 256 * 1024;
/** A message id is remembered this long, so a redelivered webhook is handled once. */
const DEDUP_TTL_MS = 20 * 60 * 1000;
const DEDUP_LIMIT = 5000;
/** HMAC-SHA256 as lowercase hex, for platforms that sign with a shared secret. */
export function hmacSha256Hex(key, data) {
    return createHmac("sha256", key).update(data, "utf-8").digest("hex");
}
/** Constant-time string equality; unequal lengths are not equal. */
export function safeEqual(left, right) {
    const a = Buffer.from(left, "utf-8");
    const b = Buffer.from(right, "utf-8");
    return a.length === b.length && timingSafeEqual(a, b);
}
/** Remembers recent message keys, so a redelivered message reaches the handler once. */
class SeenKeys {
    seen = new Map();
    isSeen(key, now) {
        const seenAt = this.seen.get(key);
        return seenAt !== undefined && now - seenAt < DEDUP_TTL_MS;
    }
    /** Called only after the message is stored, so a message that failed to store is accepted again on redelivery. */
    markSeen(key, now) {
        this.seen.delete(key);
        this.seen.set(key, now);
        while (this.seen.size > DEDUP_LIMIT) {
            const oldest = this.seen.keys().next().value;
            if (oldest === undefined)
                break;
            this.seen.delete(oldest);
        }
    }
}
function readBody(request) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        request.on("data", (chunk) => {
            size += chunk.length;
            if (size <= MAX_BODY_BYTES)
                chunks.push(chunk);
        });
        request.on("end", () => resolve(size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks).toString("utf-8")));
        request.on("error", reject);
    });
}
function respond(response, status, body = "") {
    response.writeHead(status, { "Content-Type": "text/plain" });
    response.end(body);
}
async function handle(request, response, options, seen) {
    const { route, allowed, onMessage, log } = options;
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && route.health === true && url.pathname === "/health")
        return respond(response, 200, "ok");
    if (url.pathname !== route.path)
        return respond(response, 404);
    if (request.method === "GET" && route.challenge) {
        const answer = route.challenge(url.searchParams);
        return respond(response, answer.status, answer.body);
    }
    if (request.method !== "POST")
        return respond(response, 405);
    if (route.ready && !route.ready())
        return respond(response, 503);
    const body = await readBody(request);
    if (body === undefined)
        return respond(response, 413);
    if (!(await route.verify(request.headers, body))) {
        log(`WARN: ${route.path} webhook rejected: authentication failed`);
        return respond(response, 401);
    }
    let messages;
    try {
        messages = await route.parse(body);
    }
    catch {
        return respond(response, 400);
    }
    const now = Date.now();
    for (const message of messages) {
        if (!allowed(message)) {
            log(`${message.platform} message from a sender outside the allow list ignored`);
            continue;
        }
        const key = `${message.platform}:${message.messageId}`;
        if (seen.isSeen(key, now))
            continue;
        try {
            onMessage(message);
        }
        catch (error) {
            log(`ERROR: ${route.path} message could not be handled: ${String(error)}`);
            return respond(response, 500);
        }
        seen.markSeen(key, now);
    }
    return respond(response, 200);
}
/** Serves one platform route until close() is called. The bound address is logged, never the secrets. */
export async function startWebhookChannel(options) {
    const seen = new SeenKeys();
    const server = createServer((request, response) => {
        handle(request, response, options, seen).catch((error) => {
            options.log(`ERROR: ${options.route.path} webhook failed: ${String(error)}`);
            response.destroy();
        });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port, options.host, () => {
            server.off("error", reject);
            resolve();
        });
    });
    const { port } = server.address();
    options.log(`webhook ${options.route.path} listening on ${options.host}:${port}`);
    return {
        port,
        close: () => new Promise((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        }),
    };
}
/** Serves the route until the signal aborts, then closes the server. */
export async function serveWebhookUntil(options, signal) {
    const channel = await startWebhookChannel(options);
    await new Promise((resolve) => {
        if (signal.aborted)
            return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await channel.close();
}
