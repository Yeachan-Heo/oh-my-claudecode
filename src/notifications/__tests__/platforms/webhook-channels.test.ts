import { createHmac } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import { startWebhookChannel, WebhookStorageError, type WebhookChannel } from "../../platforms/webhook-channel.js";
import { BotKeys } from "../../platforms/teams-auth.js";
import { TeamsReferenceStore, teamsRoute } from "../../platforms/teams.js";
import { nextcloudTalkRoute, nextcloudTalkSettings, sendNextcloudTalk } from "../../platforms/nextcloud-talk.js";
import { sendSynologyChat, synologyChatRoute } from "../../platforms/synology-chat.js";
import { sendZaloBot, zaloBotRoute } from "../../platforms/zalo-bot.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";

const open: WebhookChannel[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((channel) => channel.close()));
});

interface Harness {
  port: number;
  received: InboundMessage[];
}

async function serve(
  route: Parameters<typeof startWebhookChannel>[0]["route"],
  allowed: (message: InboundMessage) => boolean = () => true,
): Promise<Harness> {
  const received: InboundMessage[] = [];
  const channel = await startWebhookChannel({
    route,
    host: "127.0.0.1",
    port: 0,
    allowed,
    onMessage: (message) => received.push(message),
    log: () => undefined,
  });
  open.push(channel);
  return { port: channel.port, received };
}

function ncSignature(secret: string, random: string, body: string): string {
  return createHmac("sha256", secret).update(random + body).digest("hex");
}

function ncBody(text: string, messageId: string): string {
  return JSON.stringify({
    type: "Create",
    actor: { type: "Person", id: "users/alice", name: "Alice" },
    object: { type: "Note", id: messageId, name: "message", content: JSON.stringify({ message: text }) },
    target: { type: "Collection", id: "roomtok", name: "room" },
  });
}

describe("nextcloud talk webhook", () => {
  const secret = "nc-secret-0123456789abcdef";
  const route = nextcloudTalkRoute(secret);

  it("refuses a bad signature with 401 and passes nothing on", async () => {
    const harness = await serve(route);
    const body = ncBody("hello", "77");
    const response = await fetch(`http://127.0.0.1:${harness.port}/nextcloud-talk-webhook`, {
      method: "POST",
      headers: { "X-Nextcloud-Talk-Random": "abc", "X-Nextcloud-Talk-Signature": "00" },
      body,
    });
    expect(response.status).toBe(401);
    expect(harness.received).toHaveLength(0);
  });

  it("accepts a signed message once per id", async () => {
    const harness = await serve(route);
    const body = ncBody("hello", "77");
    const random = "r4nd0m";
    const send = () =>
      fetch(`http://127.0.0.1:${harness.port}/nextcloud-talk-webhook`, {
        method: "POST",
        headers: {
          "X-Nextcloud-Talk-Random": random,
          "X-Nextcloud-Talk-Signature": ncSignature(secret, random, body),
        },
        body,
      });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(harness.received).toEqual([
      {
        platform: "nextcloud-talk",
        chat: "roomtok",
        senderId: "alice",
        sender: "Alice",
        messageId: "77",
        text: "hello",
      },
    ]);
  });

  it("drops messages from senders outside the allow list", async () => {
    const harness = await serve(route, () => false);
    const body = ncBody("hello", "78");
    const random = "q1";
    const response = await fetch(`http://127.0.0.1:${harness.port}/nextcloud-talk-webhook`, {
      method: "POST",
      headers: { "X-Nextcloud-Talk-Random": random, "X-Nextcloud-Talk-Signature": ncSignature(secret, random, body) },
      body,
    });
    expect(response.status).toBe(200);
    expect(harness.received).toHaveLength(0);
  });

  it("sends a bot message signed with the bot random header", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    const env = { OMC_NEXTCLOUD_TALK_SECRET: secret, OMC_NEXTCLOUD_TALK_BASE_URL: "https://cloud.example", OMC_NEXTCLOUD_TALK_ROOM: "roomtok" };
    expect(nextcloudTalkSettings(env)).toMatchObject({ room: "roomtok", baseUrl: "https://cloud.example" });
    const result = await sendNextcloudTalk({ platform: "x", event: "e", message: "reply", sessionId: "s" } as never, env, fakeFetch);
    expect(result.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://cloud.example/ocs/v2.php/apps/spreed/api/v1/bot/roomtok/message");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["OCS-APIRequest"]).toBe("true");
    expect(headers["X-Nextcloud-Talk-Bot-Signature"]).toBe(
      ncSignature(secret, headers["X-Nextcloud-Talk-Bot-Random"], "reply"),
    );
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ message: "reply" });
  });
});

describe("synology chat webhook", () => {
  const token = "syn-token-0123456789abcdef";
  const route = synologyChatRoute(token);

  it("refuses a wrong token with 401", async () => {
    const harness = await serve(route);
    const response = await fetch(`http://127.0.0.1:${harness.port}/synology-chat-webhook`, {
      method: "POST",
      body: new URLSearchParams({ token: "nope", user_id: "7", username: "bob", text: "hi", post_id: "1" }),
    });
    expect(response.status).toBe(401);
    expect(harness.received).toHaveLength(0);
  });

  it("accepts a correct token once per post id", async () => {
    const harness = await serve(route);
    const form = new URLSearchParams({ token, user_id: "7", username: "bob", text: "hi", post_id: "41" });
    await fetch(`http://127.0.0.1:${harness.port}/synology-chat-webhook`, { method: "POST", body: form });
    await fetch(`http://127.0.0.1:${harness.port}/synology-chat-webhook`, { method: "POST", body: form });
    expect(harness.received).toEqual([
      { platform: "synology-chat", chat: "7", senderId: "7", sender: "bob", messageId: "41", text: "hi" },
    ]);
  });

  it("posts the reply as the payload field of the incoming webhook", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body) });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const env = { OMC_SYNOLOGY_CHAT_WEBHOOK_URL: "https://nas.example/webapi/entry.cgi?api=x" };
    const result = await sendSynologyChat({ platform: "x", event: "e", message: "reply", sessionId: "s" } as never, env, fakeFetch);
    expect(result.success).toBe(true);
    expect(calls[0].url).toBe(env.OMC_SYNOLOGY_CHAT_WEBHOOK_URL);
    expect(new URLSearchParams(calls[0].body).get("payload")).toBe(JSON.stringify({ text: "reply" }));
  });

  it("reports the error code, and not the webhook address, when the webhook answers 200 with success false", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ success: false, error: { code: 404 } }), { status: 200 })) as typeof fetch;
    const env = { OMC_SYNOLOGY_CHAT_WEBHOOK_URL: "https://nas.example/webhook/secret-path-7f3a" };
    const result = await sendSynologyChat({ platform: "x", event: "e", message: "reply", sessionId: "s" } as never, env, fakeFetch);
    expect(result).toEqual({ platform: "synology-chat", success: false, error: "Synology Chat send failed: error code 404" });
  });

  it("reports a refusal without an error code as refused, not as an undefined code", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ success: false }), { status: 200 })) as typeof fetch;
    const env = { OMC_SYNOLOGY_CHAT_WEBHOOK_URL: "https://nas.example/webhook/secret-path-7f3a" };
    const result = await sendSynologyChat({ platform: "x", event: "e", message: "reply", sessionId: "s" } as never, env, fakeFetch);
    expect(result).toEqual({
      platform: "synology-chat",
      success: false,
      error: "Synology Chat send failed: refused without an error code",
    });
  });

  it("reports the HTTP status when the webhook answers 500", async () => {
    const fakeFetch = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const env = { OMC_SYNOLOGY_CHAT_WEBHOOK_URL: "https://nas.example/webhook/secret-path-7f3a" };
    const result = await sendSynologyChat({ platform: "x", event: "e", message: "reply", sessionId: "s" } as never, env, fakeFetch);
    expect(result).toEqual({ platform: "synology-chat", success: false, error: "Synology Chat send failed: HTTP 500" });
  });

  it.each([
    ["an empty 200", ""],
    ["a 200 that is not JSON", "<html>ok</html>"],
    ["a 200 with success true", JSON.stringify({ success: true })],
  ])("counts %s as sent", async (_label, reply) => {
    const fakeFetch = (async () => new Response(reply, { status: 200 })) as typeof fetch;
    const env = { OMC_SYNOLOGY_CHAT_WEBHOOK_URL: "https://nas.example/webhook/secret-path-7f3a" };
    const result = await sendSynologyChat({ platform: "x", event: "e", message: "reply", sessionId: "s" } as never, env, fakeFetch);
    expect(result).toEqual({ platform: "synology-chat", success: true });
  });
});

describe("zalo bot webhook", () => {
  const secret = "zalo-secret-0123456789abcdef";
  const route = zaloBotRoute(secret);
  // The body as the Zalo Bot webhook documentation sends it: event_name and message on the top level.
  const body = JSON.stringify({
    event_name: "message.text.received",
    message: {
      message_id: "2d758cb5e222177a4e35",
      date: 1750316131602,
      message_type: "CHAT_TEXT",
      from: { id: "6ede9afa66b88fe6d6a9", display_name: "Ted", is_bot: false },
      chat: { id: "c-5", chat_type: "PRIVATE" },
      text: "ping",
    },
  });

  it("refuses a wrong secret token with 401", async () => {
    const harness = await serve(route);
    const response = await fetch(`http://127.0.0.1:${harness.port}/zalo-bot-webhook`, {
      method: "POST",
      headers: { "X-Bot-Api-Secret-Token": "wrong" },
      body,
    });
    expect(response.status).toBe(401);
    expect(harness.received).toHaveLength(0);
  });

  it("accepts the secret token once per message id", async () => {
    const harness = await serve(route);
    const send = () =>
      fetch(`http://127.0.0.1:${harness.port}/zalo-bot-webhook`, {
        method: "POST",
        headers: { "X-Bot-Api-Secret-Token": secret },
        body,
      });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(harness.received).toEqual([
      { platform: "zalo-bot", chat: "c-5", senderId: "6ede9afa66b88fe6d6a9", sender: "Ted", messageId: "2d758cb5e222177a4e35", text: "ping" },
    ]);
  });

  it("sends through the bot API with the token in the path", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body) });
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }) as typeof fetch;
    const env = { OMC_ZALO_BOT_TOKEN: "123:abc", OMC_ZALO_BOT_HOME_CHANNEL: "c-5" };
    const result = await sendZaloBot({ platform: "x", event: "e", message: "pong", sessionId: "s" } as never, env, fakeFetch);
    expect(result.success).toBe(true);
    expect(calls[0].url).toBe("https://bot-api.zaloplatforms.com/bot123:abc/sendMessage");
    expect(JSON.parse(calls[0].body)).toEqual({ chat_id: "c-5", text: "pong" });
  });
});

describe("send timeout", () => {
  const payload = { platform: "x", event: "e", message: "reply", sessionId: "s" } as never;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["nextcloud-talk", sendNextcloudTalk, { OMC_NEXTCLOUD_TALK_SECRET: "k", OMC_NEXTCLOUD_TALK_BASE_URL: "https://cloud.example", OMC_NEXTCLOUD_TALK_ROOM: "r" }],
    ["synology-chat", sendSynologyChat, { OMC_SYNOLOGY_CHAT_WEBHOOK_URL: "https://nas.example/hook" }],
    ["zalo-bot", sendZaloBot, { OMC_ZALO_BOT_TOKEN: "123:abc", OMC_ZALO_BOT_HOME_CHANNEL: "c-5" }],
  ])("%s reports a failed send when the server never answers", async (_id, send, env) => {
    const expired = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expired.signal);
    const stalled = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("timed out")));
      })) as typeof fetch;
    const result = send(payload, env, stalled);
    expect(timeout).toHaveBeenCalledWith(10_000);
    expired.abort();
    expect(await result).toMatchObject({ success: false, error: expect.stringContaining("timed out") });
  });
});

describe("answer when a verified body cannot be stored", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(realpathSync.native(tmpdir()), "webhook-channels-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("answers 500 when the route reports a storage failure", async () => {
    const harness = await serve({
      path: "/store-test",
      verify: () => true,
      parse: () => {
        throw new WebhookStorageError("could not be saved");
      },
    });
    const response = await fetch(`http://127.0.0.1:${harness.port}/store-test`, { method: "POST", body: "{}" });
    expect(response.status).toBe(500);
    expect(harness.received).toHaveLength(0);
  });

  it("keeps 400 for a body the route cannot parse", async () => {
    const harness = await serve({
      path: "/store-test",
      verify: () => true,
      parse: (body) => {
        JSON.parse(body);
        return [];
      },
    });
    const response = await fetch(`http://127.0.0.1:${harness.port}/store-test`, { method: "POST", body: "{" });
    expect(response.status).toBe(400);
    expect(harness.received).toHaveLength(0);
  });

  it("answers 500 when the Teams conversation reference cannot be saved", async () => {
    // A regular file sits where the store's folder must be, so the reference cannot be written.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    const route = teamsRoute({
      appId: "app-1",
      tenantId: "tenant-1",
      keys: new BotKeys("http://127.0.0.1:9/keys"),
      store: new TeamsReferenceStore(join(blocker, "refs.json")),
      allowed: () => true,
    });
    // The signature check is not under test here: the activity is read without it.
    const harness = await serve({ ...route, verify: () => true });
    const activity = {
      type: "message",
      id: "act-1",
      text: "hello bot",
      serviceUrl: "https://smba.example.com/amer/",
      from: { id: "29:user", aadObjectId: "aad-1", name: "Ann" },
      recipient: { id: "28:bot" },
      conversation: { id: "a:dm-1", conversationType: "personal", tenantId: "tenant-1" },
      channelData: { tenant: { id: "tenant-1" } },
    };
    const response = await fetch(`http://127.0.0.1:${harness.port}/api/messages`, {
      method: "POST",
      body: JSON.stringify(activity),
    });
    expect(response.status).toBe(500);
    expect(harness.received).toHaveLength(0);
  });
});

describe("registration", () => {
  it("registers the three webhook platforms behind their switches", () => {
    for (const id of ["nextcloud-talk", "synology-chat", "zalo-bot"]) {
      expect(platformAdapter(id)?.id).toBe(id);
    }
    expect(isAdapterActivated("nextcloud-talk", { OMC_NEXTCLOUD_TALK: "1" })).toBe(true);
    expect(isAdapterActivated("synology-chat", {})).toBe(false);
  });
});
