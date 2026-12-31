import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationPayload } from "../../types.js";
import type { InboundMessage } from "../../inbound-router.js";
import { senderAllowed } from "../../platforms/inbound.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";
import { deferredMediaOf } from "../../platforms/deferred-media.js";
import {
  renderWhatsAppCloudMedia,
  sendWhatsAppCloud,
  splitForWhatsAppCloud,
  WHATSAPP_CLOUD_MAX_TEXT_CHARS,
  WHATSAPP_CLOUD_PATH,
  whatsAppCloudAdapter,
  whatsAppCloudBeforePrompt,
  whatsAppCloudRoute,
  whatsAppCloudSettings,
} from "../../platforms/whatsapp-cloud.js";
import { startWebhookChannel, type WebhookChannel } from "../../platforms/webhook-channel.js";
import { getGlobalOmcStatePath } from "../../../utils/paths.js";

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

/** The sender gate of the tests: the env list only, never the pairing file of the machine. */
function gate(senderId: string): boolean {
  return senderAllowed("whatsapp-cloud", senderId, env, join(dir, "no-pairing.json"));
}

/** A WhatsApp image message from a sender, with an optional caption. */
function imageMessage(from: string, id: string, caption?: string): Record<string, unknown> {
  const image = { id: "media-1", mime_type: "image/jpeg", ...(caption === undefined ? {} : { caption }) };
  return { from, id, timestamp: "1", type: "image", image };
}

/** The calls made to the Graph API or the media host through the global fetch. The webhook POST is not one of them. */
function mediaCalls(calls: unknown[][]): unknown[][] {
  return calls.filter(([input]) => /^https:\/\/(graph\.facebook\.com|lookaside\.example)/.test(String(input)));
}

async function serve(settings: ReturnType<typeof whatsAppCloudSettings>): Promise<{ port: number; received: InboundMessage[] }> {
  const received: InboundMessage[] = [];
  const channel = await startWebhookChannel({
    route: whatsAppCloudRoute({ settings, allowed: gate }),
    host: "127.0.0.1",
    port: 0,
    allowed: (message) => gate(message.senderId),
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

  it("splits a long approval question so the buttons sit in a body of at most 1024 characters", async () => {
    const fake = fakeFetch(() => json({ messages: [{ id: "wamid-long" }] }));
    const approval = payload({
      event: "approval-request",
      message: "y".repeat(1500),
      approval: { runsRoot: "/runs", runId: "run-1", activationId: "act-1" },
    });
    await sendWhatsAppCloud(approval, env, fake.fetch);
    expect(fake.calls).toHaveLength(2);
    const first = JSON.parse(String(fake.calls[0].init?.body)) as { type: string; text: { body: string } };
    expect(first.type).toBe("text");
    expect(first.text.body).toHaveLength(1024);
    const last = JSON.parse(String(fake.calls[1].init?.body)) as {
      type: string;
      interactive: { body: { text: string }; action: { buttons: Array<{ reply: { id: string } }> } };
    };
    expect(last.type).toBe("interactive");
    expect(last.interactive.body.text).toHaveLength(476);
    expect(last.interactive.action.buttons.map((button) => button.reply.id)).toEqual(["approve:act-1", "deny:act-1"]);
  });

  it("reports the 24 hour window as a failed result, not a thrown error", async () => {
    const fake = fakeFetch(() => json({ error: { code: 131047, message: "Re-engagement message" } }, 400));
    const result = await sendWhatsAppCloud(payload(), env, fake.fetch);
    expect(result).toEqual({ platform: "whatsapp-cloud", success: false, error: "24h window closed" });
  });
});

describe("whatsapp-cloud media (T5)", () => {
  const mediaEnv: NodeJS.ProcessEnv = { ...env, OMC_CHANNEL_MEDIA: "1" };

  beforeEach(() => {
    process.env.OMC_CHANNEL_MEDIA = "1";
  });

  afterEach(() => {
    delete process.env.OMC_CHANNEL_MEDIA;
    vi.restoreAllMocks();
  });

  /** The Graph lookup and download of one image. Any other call is the read receipt. */
  function mediaFetch(): { fetch: typeof fetch; calls: Call[] } {
    return fakeFetch((url) => {
      if (url === `${GRAPH}/media-1`) return json({ url: "https://lookaside.example/media-1", mime_type: "image/jpeg", file_size: 4 });
      if (url === "https://lookaside.example/media-1") return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { status: 200 });
      return json({ messages: [{ id: "wamid-status" }] });
    });
  }

  /** The messages of a body as the route parses them, with the test gate. */
  function parsed(body: string): InboundMessage[] {
    return whatsAppCloudRoute({ settings: whatsAppCloudSettings(env), allowed: gate }).parse(body) as InboundMessage[];
  }

  it("names no file of a sender outside the gate and fetches nothing", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    expect(parsed(envelope([imageMessage("15550123", "wamid-out")]))).toEqual([]);
    expect(mediaCalls(spy.mock.calls)).toHaveLength(0);
  });

  it("logs a message from a sender outside the gate, so the refusal is visible", async () => {
    const lines: string[] = [];
    const route = whatsAppCloudRoute({ settings: whatsAppCloudSettings(env), allowed: gate, log: (line) => lines.push(line) });
    expect(await route.parse(envelope([imageMessage("15550123", "wamid-out-log")]))).toEqual([]);
    expect(lines).toEqual(["whatsapp-cloud message from a sender outside the allow list ignored"]);
  });

  it("answers 200 to a media message of a listed sender without fetching its files", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const body = envelope([imageMessage(OWNER, "wamid-img")]);
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    expect(received).toHaveLength(1);
    expect(deferredMediaOf(received[0])).toEqual({
      typed: "",
      files: [{ name: "media-1.jpg", mime: "image/jpeg", url: "media-1", bot: true }],
    });
    expect(mediaCalls(spy.mock.calls)).toHaveLength(0);
  });

  it("fetches the files of a listed sender by media id with the bearer token, when the message is handled", async () => {
    const { port, received } = await serve(whatsAppCloudSettings(env));
    const body = envelope([imageMessage(OWNER, "wamid-img")]);
    expect((await postBody(port, body, signed(body))).status).toBe(200);
    const fake = mediaFetch();
    const message = received[0];
    const rendered = await renderWhatsAppCloudMedia(message, {
      env: mediaEnv,
      fetchImpl: fake.fetch,
      inboxDir: join(dir, "media-inbox"),
      maxBytes: 1024 * 1024,
      allowed: gate,
    });
    expect(rendered).toBe(true);
    const file = join(dir, "media-inbox", "wamid-img", "media-1.jpg");
    expect(message.text).toBe(`[user sent 1 attachment(s)] [attachment: ${file}]`);
    expect(readFileSync(file)).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    const download = fake.calls.find((call) => call.url === "https://lookaside.example/media-1");
    expect((download?.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);

    expect(await whatsAppCloudBeforePrompt(message, env, fake.fetch)).toBe(true);
    const read = fake.calls.find((call) => call.url === `${GRAPH}/${PHONE}/messages`);
    expect(JSON.parse(String(read?.init?.body))).toMatchObject({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid-img",
      typing_indicator: { type: "text" },
    });
  });

  it("fetches a redelivered message's files once: the second render reads the marker", async () => {
    const fake = mediaFetch();
    const options = { env: mediaEnv, fetchImpl: fake.fetch, inboxDir: join(dir, "again-inbox"), maxBytes: 1024 * 1024, allowed: gate };
    const [first] = parsed(envelope([imageMessage(OWNER, "wamid-again")]));
    await renderWhatsAppCloudMedia(first, options);
    const downloads = fake.calls.length;
    const [second] = parsed(envelope([imageMessage(OWNER, "wamid-again")]));
    await renderWhatsAppCloudMedia(second, options);
    expect(fake.calls).toHaveLength(downloads);
    expect(second.text).toBe(first.text);
  });

  it("names and fetches no file when OMC_CHANNEL_MEDIA is off, and keeps the caption", () => {
    delete process.env.OMC_CHANNEL_MEDIA;
    const spy = vi.spyOn(globalThis, "fetch");
    const [message] = parsed(envelope([imageMessage(OWNER, "wamid-off", "look")]));
    expect(message.text).toBe("look");
    expect(deferredMediaOf(message)).toBeUndefined();
    expect(mediaCalls(spy.mock.calls)).toHaveLength(0);
  });

  it("keeps only the text and fetches nothing when the render runs with OMC_CHANNEL_MEDIA off", async () => {
    const [message] = parsed(envelope([imageMessage(OWNER, "wamid-render-off", "look")]));
    expect(deferredMediaOf(message)).toBeDefined();
    const fake = mediaFetch();
    const rendered = await renderWhatsAppCloudMedia(message, {
      env,
      fetchImpl: fake.fetch,
      inboxDir: join(dir, "render-off-inbox"),
      maxBytes: 1024 * 1024,
      allowed: gate,
    });
    expect(rendered).toBe(true);
    expect(message.text).toBe("look");
    expect(fake.calls).toHaveLength(0);
    expect(existsSync(join(dir, "render-off-inbox"))).toBe(false);
  });

  it("does not fetch the files of a sender that left the allow list before the message is handled", async () => {
    const [message] = parsed(envelope([imageMessage(OWNER, "wamid-left")]));
    const fake = mediaFetch();
    const rendered = await renderWhatsAppCloudMedia(message, {
      env: mediaEnv,
      fetchImpl: fake.fetch,
      inboxDir: join(dir, "left-inbox"),
      maxBytes: 1024 * 1024,
      allowed: () => false,
    });
    expect(rendered).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("keeps a message id of two dots inside the inbox, not in its parent", async () => {
    const parent = join(dir, "dot-parent");
    const [message] = parsed(envelope([imageMessage(OWNER, "..")]));
    const fake = mediaFetch();
    const rendered = await renderWhatsAppCloudMedia(message, {
      env: mediaEnv,
      fetchImpl: fake.fetch,
      inboxDir: join(parent, "inbox"),
      maxBytes: 1024 * 1024,
      allowed: gate,
    });
    expect(rendered).toBe(true);
    expect(existsSync(join(parent, ".rendered.json"))).toBe(false);
    expect(existsSync(join(parent, "inbox", "__", ".rendered.json"))).toBe(true);
  });
});

describe("whatsapp-cloud adapter startInbound (T5)", () => {
  beforeEach(() => {
    Object.assign(process.env, env, {
      OMC_WHATSAPP_CLOUD_PORT: "0",
      OMC_CHANNEL_MEDIA: "1",
      OMC_HOME: join(dir, "adapter-home"),
    });
  });

  afterEach(() => {
    for (const key of [...Object.keys(env), "OMC_WHATSAPP_CLOUD_PORT", "OMC_CHANNEL_MEDIA", "OMC_HOME"]) {
      delete process.env[key];
    }
  });

  it("refuses to start without the app secret and hands nothing to the handler", async () => {
    delete process.env.OMC_WHATSAPP_CLOUD_APP_SECRET;
    const logs: string[] = [];
    const received: InboundMessage[] = [];
    await whatsAppCloudAdapter.startInbound!(
      (message) => {
        received.push(message);
      },
      new AbortController().signal,
      (line) => {
        logs.push(line);
      },
    );
    expect(logs.join("\n")).toContain("OMC_WHATSAPP_CLOUD_APP_SECRET");
    expect(received).toHaveLength(0);
  });

  it("fetches the files of a handled message in the adapter's beforePrompt hook and stores them in the inbox", async () => {
    const [message] = whatsAppCloudRoute({ settings: whatsAppCloudSettings(env), allowed: gate }).parse(
      envelope([imageMessage(OWNER, "wamid-hook")]),
    ) as InboundMessage[];
    const fake = fakeFetch((url) => {
      if (url === `${GRAPH}/media-1`) return json({ url: "https://lookaside.example/media-1", mime_type: "image/jpeg", file_size: 4 });
      if (url === "https://lookaside.example/media-1") return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { status: 200 });
      return json({ messages: [{ id: "wamid-status" }] });
    });
    vi.stubGlobal("fetch", fake.fetch);
    try {
      expect(await whatsAppCloudAdapter.beforePrompt!(message)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    const file = join(getGlobalOmcStatePath("notify", "whatsapp-cloud-inbox"), "wamid-hook", "media-1.jpg");
    expect(message.text).toBe(`[user sent 1 attachment(s)] [attachment: ${file}]`);
    expect(readFileSync(file)).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    expect(fake.calls.some((call) => call.url === "https://lookaside.example/media-1")).toBe(true);
  });

  it("hands a listed sender's text to the handler, and a sender outside the list gets no message and only the pairing send", async () => {
    const controller = new AbortController();
    const received: InboundMessage[] = [];
    let bound: (port: number) => void = () => undefined;
    const listening = new Promise<number>((resolve) => {
      bound = resolve;
    });
    const started = whatsAppCloudAdapter.startInbound!(
      (message) => {
        received.push(message);
      },
      controller.signal,
      (line) => {
        const match = /listening on 127\.0\.0\.1:(\d+)/.exec(line);
        if (match) bound(Number(match[1]));
      },
    );
    const port = await listening;
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === `${GRAPH}/${PHONE}/messages`) return Promise.resolve(json({ messages: [{ id: "wamid-pair" }] }));
      if (url.startsWith(GRAPH) || url.startsWith("https://lookaside.example")) return Promise.reject(new Error(`unexpected Graph call: ${url}`));
      return realFetch(input, init);
    });
    /** The pairing message is the one Graph send whose body carries the code. */
    const isPairing = (call: unknown[]): boolean =>
      String(call[0]) === `${GRAPH}/${PHONE}/messages` && String((call[1] as RequestInit | undefined)?.body).includes("Pairing code");
    const owner = envelope([textMessage(OWNER, "wamid-adapter-1", "fix the bug")]);
    expect((await postBody(port, owner, signed(owner))).status).toBe(200);
    const foreign = envelope([imageMessage("15550123", "wamid-adapter-2")]);
    expect((await postBody(port, foreign, signed(foreign))).status).toBe(200);
    // The pairing send runs after the webhook answers, so wait for it explicitly.
    await vi.waitFor(() => expect(mediaCalls(spy.mock.calls).filter(isPairing)).toHaveLength(1), { timeout: 5000 });
    const graphCalls = mediaCalls(spy.mock.calls);
    spy.mockRestore();
    controller.abort();
    await started;
    expect(received.map((message) => message.text)).toEqual(["fix the bug"]);
    expect(graphCalls.filter(isPairing)).toHaveLength(1);
    expect(graphCalls.filter((call) => !isPairing(call))).toHaveLength(0);
  });
});
