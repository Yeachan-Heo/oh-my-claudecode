import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NotificationPayload } from "../../types.js";
import type { InboundMessage } from "../../inbound-router.js";
import { senderAllowed } from "../../platforms/inbound.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";
import {
  sendWhatsAppCloud,
  splitForWhatsAppCloud,
  WHATSAPP_CLOUD_MAX_TEXT_CHARS,
  WHATSAPP_CLOUD_PATH,
  whatsAppCloudBeforePrompt,
  whatsAppCloudRoute,
  whatsAppCloudSettings,
} from "../../platforms/whatsapp-cloud.js";
import { startWebhookChannel, type WebhookChannel } from "../../platforms/webhook-channel.js";

const PHONE = "123456";
const TOKEN = "token-123";
const SECRET = "app-secret";
const VERIFY = "verify-me";
const WABA = "waba-1";
const OWNER = "15559999";
const GRAPH = "https://graph.facebook.com/v20.0";

const env: NodeJS.ProcessEnv = {
  OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID: PHONE,
  OMC_WHATSAPP_CLOUD_ACCESS_TOKEN: TOKEN,
  OMC_WHATSAPP_CLOUD_APP_SECRET: SECRET,
  OMC_WHATSAPP_CLOUD_VERIFY_TOKEN: VERIFY,
  OMC_WHATSAPP_CLOUD_WABA_ID: WABA,
  OMC_WHATSAPP_CLOUD_HOME_CHANNEL: "15550001",
  OMC_WHATSAPP_CLOUD_ALLOWED_USERS: OWNER,
};

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-cloud-test-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  url: string;
  init?: RequestInit;
}

/** A fake fetch: records each call and answers from the handler. */
function fakeFetch(handler: (url: string, init?: RequestInit) => Response): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function payload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    event: "session-end",
    sessionId: "s1",
    message: "done",
    timestamp: "2026-12-19T00:00:00Z",
    ...overrides,
  };
}

const open: WebhookChannel[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((channel) => channel.close()));
});

async function serve(
  settings: ReturnType<typeof whatsAppCloudSettings>,
  fetchImpl: typeof fetch = fakeFetch(() => json({})).fetch,
): Promise<{ port: number; received: InboundMessage[] }> {
  const received: InboundMessage[] = [];
  const channel = await startWebhookChannel({
    route: whatsAppCloudRoute({ settings, fetchImpl, inboxDir: join(dir, "inbox") }),
    host: "127.0.0.1",
    port: 0,
    allowed: (message) => senderAllowed("whatsapp-cloud", message.senderId, env, join(dir, "no-pairing.json")),
    onMessage: (message) => {
      received.push(message);
    },
    log: () => undefined,
  });
  open.push(channel);
  return { port: channel.port, received };
}

function signed(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf-8").digest("hex")}`;
}

function postBody(port: number, body: string, signature: string | null): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (signature !== null) headers["X-Hub-Signature-256"] = signature;
  return fetch(`http://127.0.0.1:${port}${WHATSAPP_CLOUD_PATH}`, { method: "POST", headers, body });
}

function envelope(messages: unknown[], wabaId = WABA): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PHONE }, messages } }] }],
  });
}

function textMessage(from: string, id: string, body: string): Record<string, unknown> {
  return { from, id, timestamp: "1700000000", type: "text", text: { body } };
}

describe("whatsapp-cloud activation (T0)", () => {
  it("registers the adapter and activates it only behind OMC_WHATSAPP_CLOUD=1", () => {
    expect(platformAdapter("whatsapp-cloud")).toBeDefined();
    expect(isAdapterActivated("whatsapp-cloud", env)).toBe(false);
    expect(isAdapterActivated("whatsapp-cloud", { ...env, OMC_WHATSAPP_CLOUD: "1" })).toBe(true);
  });

  it("reads the Graph API version from OMC_WHATSAPP_CLOUD_API_VERSION, default v20.0", () => {
    expect(whatsAppCloudSettings(env).apiVersion).toBe("v20.0");
    expect(whatsAppCloudSettings({ ...env, OMC_WHATSAPP_CLOUD_API_VERSION: "v21.0" }).apiVersion).toBe("v21.0");
  });

  it("keeps the Baileys and Teams switches on the same registry", () => {
    expect(isAdapterActivated("whatsapp", { OMC_WHATSAPP: "1" })).toBe(true);
    expect(isAdapterActivated("teams", { OMC_TEAMS: "1" })).toBe(true);
  });
});

describe("whatsapp-cloud inbound (T1)", () => {
  it("answers the Meta subscription challenge with the challenge for the right token, 403 otherwise", async () => {
    const { port } = await serve(whatsAppCloudSettings(env));
    const ok = await fetch(`http://127.0.0.1:${port}${WHATSAPP_CLOUD_PATH}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=123`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("123");
    const bad = await fetch(`http://127.0.0.1:${port}${WHATSAPP_CLOUD_PATH}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123`);
    expect(bad.status).toBe(403);
  });

  it("answers 503 to a POST when OMC_WHATSAPP_CLOUD_APP_SECRET is not set", async () => {
    const { port, received } = await serve(whatsAppCloudSettings({ ...env, OMC_WHATSAPP_CLOUD_APP_SECRET: "" }));
    const body = envelope([textMessage(OWNER, "wamid-1", "hi")]);
    expect((await postBody(port, body, signed(body, SECRET))).status).toBe(503);
    expect(received).toHaveLength(0);
  });

  it("answers 401 to a POST with a bad signature and parses nothing", async () => {
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const body = envelope([textMessage(OWNER, "wamid-2", "hi")]);
    expect((await postBody(port, body, signed(body, "other-secret"))).status).toBe(401);
    expect((await postBody(port, body, null)).status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it("accepts a signed message from a sender outside the list without injecting it", async () => {
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const body = envelope([textMessage("15550123", "wamid-3", "fix the bug")]);
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    expect(received).toHaveLength(0);
  });

  it("injects one text message from a listed sender, and only once for a redelivered id", async () => {
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const body = envelope([textMessage(OWNER, "wamid-4", "fix the bug")]);
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    expect(received.map((message) => message.text)).toEqual(["fix the bug"]);
    expect(received[0]).toMatchObject({ platform: "whatsapp-cloud", chat: OWNER, senderId: OWNER, messageId: "wamid-4" });
  });

  it("answers 200 and injects nothing for a body that only carries statuses", async () => {
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: WABA, changes: [{ field: "messages", value: { messaging_product: "whatsapp", statuses: [{ id: "wamid-9", status: "delivered" }] } }] }],
    });
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    expect(received).toHaveLength(0);
  });

  it("ignores a body addressed to another WhatsApp Business Account", async () => {
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const body = envelope([textMessage(OWNER, "wamid-5", "hi")], "waba-other");
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    expect(received).toHaveLength(0);
  });

  it("turns a button tap into the decision word and replies to the notification", async () => {
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const tap = {
      from: OWNER,
      id: "wamid-6",
      timestamp: "1700000000",
      type: "interactive",
      interactive: { type: "button_reply", button_reply: { id: "approve:act-1", title: "Approve" } },
      context: { id: "wamid-approval" },
    };
    const body = envelope([tap]);
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    expect(received[0]).toMatchObject({ text: "approve", replyTo: "wamid-approval" });
  });
});

describe("whatsapp-cloud outbound (T1)", () => {
  it("splits text into parts of at most 4096 characters", () => {
    const parts = splitForWhatsAppCloud("a".repeat(5000));
    expect(parts).toHaveLength(2);
    expect(parts.every((part) => part.length <= WHATSAPP_CLOUD_MAX_TEXT_CHARS)).toBe(true);
    expect(parts.join("")).toBe("a".repeat(5000));
  });

  it("posts each part to the phone number with the bearer token and the messaging product", async () => {
    const fake = fakeFetch(() => json({ messages: [{ id: "wamid-out" }] }));
    const result = await sendWhatsAppCloud(payload({ message: "b".repeat(5000) }), env, fake.fetch);
    expect(result).toEqual({ platform: "whatsapp-cloud", success: true, messageId: "wamid-out" });
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0].url).toBe(`${GRAPH}/${PHONE}/messages`);
    const headers = fake.calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const sent = JSON.parse(String(fake.calls[0].init?.body)) as Record<string, unknown>;
    expect(sent).toMatchObject({ messaging_product: "whatsapp", to: "15550001", type: "text" });
  });

  it("sends the approval request as interactive buttons that carry the activation id", async () => {
    const fake = fakeFetch(() => json({ messages: [{ id: "wamid-approval" }] }));
    const approval = payload({
      event: "approval-request",
      message: "Run run-1 wants to continue",
      approval: { runsRoot: "/runs", runId: "run-1", activationId: "act-1" },
    });
    await sendWhatsAppCloud(approval, env, fake.fetch);
    const sent = JSON.parse(String(fake.calls[0].init?.body)) as { type: string; interactive: { action: { buttons: Array<{ reply: { id: string } }> } } };
    expect(sent.type).toBe("interactive");
    expect(sent.interactive.action.buttons.map((button) => button.reply.id)).toEqual(["approve:act-1", "deny:act-1"]);
  });

  it("reports the 24 hour window as a failed result, not a thrown error", async () => {
    const fake = fakeFetch(() => json({ error: { code: 131047, message: "Re-engagement message" } }, 400));
    const result = await sendWhatsAppCloud(payload(), env, fake.fetch);
    expect(result).toEqual({ platform: "whatsapp-cloud", success: false, error: "24h window closed" });
  });
});

describe("whatsapp-cloud media and status (T5)", () => {
  beforeEach(() => {
    process.env.OMC_CHANNEL_MEDIA = "1";
  });

  afterEach(() => {
    delete process.env.OMC_CHANNEL_MEDIA;
  });

  it("downloads an image by media id, renders it as an attachment, and marks the message read with a typing indicator", async () => {
    const fake = fakeFetch((url) => {
      if (url === `${GRAPH}/media-1`) return json({ url: "https://lookaside.example/media-1", mime_type: "image/jpeg", file_size: 4 });
      if (url === "https://lookaside.example/media-1") return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { status: 200 });
      return json({ messages: [{ id: "wamid-status" }] });
    });
    const received: InboundMessage[] = [];
    const channel = await startWebhookChannel({
      route: whatsAppCloudRoute({ settings: whatsAppCloudSettings(env), fetchImpl: fake.fetch, inboxDir: join(dir, "media-inbox") }),
      host: "127.0.0.1",
      port: 0,
      allowed: () => true,
      onMessage: (message) => {
        received.push(message);
      },
      log: () => undefined,
    });
    open.push(channel);
    const image = { from: OWNER, id: "wamid-img", timestamp: "1", type: "image", image: { id: "media-1", mime_type: "image/jpeg" } };
    const body = envelope([image]);
    expect((await postBody(channel.port, body, signed(body))).status).toBe(200);
    expect(received[0].text).toContain("[attachment: ");
    const download = fake.calls.find((call) => call.url === "https://lookaside.example/media-1");
    expect((download?.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);

    const received2 = await whatsAppCloudBeforePrompt({ ...received[0] }, env, fake.fetch);
    expect(received2).toBe(true);
    const status = fake.calls.find((call) => call.url === `${GRAPH}/${PHONE}/messages` && String(call.init?.body).includes('"status":"read"'));
    expect(JSON.parse(String(status?.init?.body))).toMatchObject({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid-img",
      typing_indicator: { type: "text" },
    });
  });
});
