import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import { openIngressQueue, type IngressQueue } from "../../ingress-queue.js";
import { durableInbound, isAdapterInboundPayload } from "../../platforms/durable-inbound.js";
import { nextcloudTalkRoute } from "../../platforms/nextcloud-talk.js";
import { registerPlatform, type InboundHandler } from "../../platforms/registry.js";
import { startWebhookChannel, type WebhookChannel } from "../../platforms/webhook-channel.js";
import {
  RateLimiter,
  startAdapterInbound,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../../reply-listener.js";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-durable-inbound-")));
  process.env.OMC_HOME = dir;
  return dir;
});

const secret = "nc-secret-0123456789abcdef";
const DURABLE_FAKE_ID = "durablefake";
const open: WebhookChannel[] = [];
let queue: IngressQueue | undefined;

afterEach(async () => {
  await Promise.all(open.splice(0).map((channel) => channel.close()));
  queue?.close();
  queue = undefined;
});

afterAll(() => {
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
});

function signedRequest(messageId: string, text: string): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify({
    type: "Create",
    actor: { type: "Person", id: "users/alice", name: "Alice" },
    object: { type: "Note", id: messageId, name: "message", content: JSON.stringify({ message: text }) },
    target: { type: "Collection", id: "roomtok", name: "room" },
  });
  const random = "r4nd0m";
  const signature = createHmac("sha256", secret).update(random + body).digest("hex");
  return { body, headers: { "X-Nextcloud-Talk-Random": random, "X-Nextcloud-Talk-Signature": signature } };
}

async function serveInto(handler: ReturnType<typeof durableInbound>): Promise<number> {
  const channel = await startWebhookChannel({
    route: nextcloudTalkRoute(secret),
    host: "127.0.0.1",
    port: 0,
    allowed: () => true,
    onMessage: handler,
    log: () => undefined,
  });
  open.push(channel);
  return channel.port;
}

async function send(port: number, messageId: string, text: string): Promise<number> {
  const request = signedRequest(messageId, text);
  const response = await fetch(`http://127.0.0.1:${port}/nextcloud-talk-webhook`, {
    method: "POST",
    headers: request.headers,
    body: request.body,
  });
  return response.status;
}

describe("durable inbound for webhook channels", () => {
  it("stores an accepted message in the queue before answering, and stores a redelivery once", async () => {
    const store = openIngressQueue(":memory:");
    queue = store;
    const port = await serveInto(durableInbound(() => store));
    expect(await send(port, "91", "hello")).toBe(200);
    expect(await send(port, "91", "hello")).toBe(200);
    const rows = store.due(Date.now() + 1000);
    expect(rows).toHaveLength(1);
    expect(rows[0].platform).toBe("nextcloud-talk");
    expect(isAdapterInboundPayload(rows[0].payload)).toBe(true);
    expect(rows[0].payload).toMatchObject({ kind: "adapter-inbound", message: { messageId: "91", text: "hello" } });
  });

  it("answers 500 when the queue cannot store the message, so the platform retries", async () => {
    const port = await serveInto(
      durableInbound(() => {
        throw new Error("disk full");
      }),
    );
    expect(await send(port, "92", "lost?")).toBe(500);
  });

  it("a durable adapter's store that throws fails at the adapter's call, so the webhook answers 500 and the platform retries", async () => {
    const adapterHandlers: InboundHandler[] = [];
    registerPlatform({
      id: DURABLE_FAKE_ID,
      durableInbound: true,
      send: () => Promise.reject(new Error("the durable fake adapter does not send")),
      startInbound: async (onMessage) => {
        adapterHandlers.push(onMessage);
      },
    });
    process.env.OMC_DURABLEFAKE = "1";
    try {
      const store = () => {
        throw new Error("disk full");
      };
      const handle = vi.fn();
      startAdapterInbound(
        {} as ReplyListenerDaemonConfig,
        {} as ReplyListenerState,
        new RateLimiter(100),
        new AbortController().signal,
        () => undefined,
        handle,
        store,
      );
      const [onMessage] = adapterHandlers;
      if (onMessage === undefined) throw new Error("the durable fake adapter did not start its inbound loop");

      const message: InboundMessage = {
        platform: "nextcloud-talk",
        chat: "roomtok",
        senderId: "users/alice",
        sender: "Alice",
        messageId: "93",
        text: "lost?",
      };
      expect(() => onMessage(message)).toThrow("disk full");

      const port = await serveInto(onMessage);
      expect(await send(port, "93", "lost?")).toBe(500);
      expect(handle).not.toHaveBeenCalled();
    } finally {
      delete process.env.OMC_DURABLEFAKE;
    }
  });

  it("does not read a plain injection row as an inbound message", () => {
    expect(isAdapterInboundPayload({ paneId: "%1", text: "x", platform: "telegram" })).toBe(false);
    expect(isAdapterInboundPayload({ kind: "adapter-inbound" })).toBe(false);
  });
});
