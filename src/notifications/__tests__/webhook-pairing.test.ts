import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../inbound-router.js";
import { NEXTCLOUD_TALK_PATH, nextcloudTalkAdapter } from "../platforms/nextcloud-talk.js";
import { approvePairing, pairingPaths } from "../platforms/pairing.js";
import type { PlatformAdapter } from "../platforms/registry.js";
import { WHATSAPP_CLOUD_PATH, whatsAppCloudAdapter } from "../platforms/whatsapp-cloud.js";
import { ZALO_BOT_PATH, zaloBotAdapter } from "../platforms/zalo-bot.js";

const OWNER_CHAT = "owner-chat";
const LISTED = "owner-1";
const STRANGER = "stranger";
const TEXT = "secret text";
const HOST = "127.0.0.1";
const ZALO_SECRET = "zalo-secret-0123456789";
const WA_SECRET = "wa-secret-0123456789";
const WA_WABA = "waba-1";
const NC_SECRET = "nc-secret-0123456789";
const NC_RANDOM = "r4nd0m";

interface Channel {
  adapter: PlatformAdapter;
  path: string;
  env: Record<string, string>;
  /** The webhook body of one text message from a sender. */
  body(sender: string, messageId: string, text: string): string;
  /** The headers that carry the platform's check over the body; a wrong check when signed is false. */
  headers(body: string, signed: boolean): Record<string, string>;
}

function hmac(key: string, data: string): string {
  return createHmac("sha256", key).update(data, "utf-8").digest("hex");
}

function waEnvelope(messages: unknown[]): unknown {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: WA_WABA, changes: [{ field: "messages", value: { messages } }] }],
  };
}

const channels: Channel[] = [
  {
    adapter: zaloBotAdapter,
    path: ZALO_BOT_PATH,
    env: {
      OMC_ZALO_BOT_TOKEN: "123:abc",
      OMC_ZALO_BOT_SECRET: ZALO_SECRET,
      OMC_ZALO_BOT_HOME_CHANNEL: OWNER_CHAT,
      OMC_ZALO_BOT_HOST: HOST,
      OMC_ZALO_BOT_PORT: "0",
      OMC_ZALO_BOT_ALLOWED_USERS: LISTED,
    },
    body: (sender, messageId, text) =>
      JSON.stringify({
        event_name: "message.text.received",
        message: {
          message_id: messageId,
          from: { id: sender, display_name: sender },
          chat: { id: `chat-${sender}` },
          text,
        },
      }),
    headers: (_body, signed) => ({ "X-Bot-Api-Secret-Token": signed ? ZALO_SECRET : "wrong" }),
  },
  {
    adapter: whatsAppCloudAdapter,
    path: WHATSAPP_CLOUD_PATH,
    env: {
      OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID: "phone-1",
      OMC_WHATSAPP_CLOUD_ACCESS_TOKEN: "wa-token",
      OMC_WHATSAPP_CLOUD_APP_SECRET: WA_SECRET,
      OMC_WHATSAPP_CLOUD_VERIFY_TOKEN: "wa-verify",
      OMC_WHATSAPP_CLOUD_WABA_ID: WA_WABA,
      OMC_WHATSAPP_CLOUD_HOME_CHANNEL: OWNER_CHAT,
      OMC_WHATSAPP_CLOUD_HOST: HOST,
      OMC_WHATSAPP_CLOUD_PORT: "0",
      OMC_WHATSAPP_CLOUD_ALLOWED_USERS: LISTED,
      OMC_CHANNEL_MEDIA: "1",
    },
    body: (sender, messageId, text) =>
      JSON.stringify(waEnvelope([{ from: sender, id: messageId, type: "text", text: { body: text } }])),
    headers: (body, signed) => ({ "X-Hub-Signature-256": `sha256=${signed ? hmac(WA_SECRET, body) : "00"}` }),
  },
  {
    adapter: nextcloudTalkAdapter,
    path: NEXTCLOUD_TALK_PATH,
    env: {
      OMC_NEXTCLOUD_TALK_SECRET: NC_SECRET,
      OMC_NEXTCLOUD_TALK_BASE_URL: "https://cloud.example",
      OMC_NEXTCLOUD_TALK_ROOM: OWNER_CHAT,
      OMC_NEXTCLOUD_TALK_HOST: HOST,
      OMC_NEXTCLOUD_TALK_PORT: "0",
      OMC_NEXTCLOUD_TALK_ALLOWED_USERS: LISTED,
    },
    body: (sender, messageId, text) =>
      JSON.stringify({
        type: "Create",
        actor: { type: "Person", id: `users/${sender}`, name: sender },
        object: { type: "Note", id: messageId, name: "message", content: JSON.stringify({ message: text }) },
        target: { type: "Collection", id: OWNER_CHAT, name: "room" },
      }),
    headers: (body, signed) => ({
      "X-Nextcloud-Talk-Random": NC_RANDOM,
      "X-Nextcloud-Talk-Signature": signed ? hmac(NC_SECRET, NC_RANDOM + body) : "00",
    }),
  },
];

const realFetch = globalThis.fetch;

/** Outbound calls of the adapters, recorded by the stubbed global fetch. Local requests to the webhook go through. */
let sent: Array<{ url: string; body: string }>;
let dir: string;
let restoreEnv: () => void = () => undefined;

/** Sets variables and returns the function that puts the previous values back. */
function setEnv(vars: Record<string, string>): () => void {
  const previous = Object.keys(vars).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, vars);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

interface Running {
  port: number;
  received: InboundMessage[];
  stop(): Promise<void>;
}

/** Starts the adapter's own inbound listener on an ephemeral port and records what its handler receives. */
async function start(adapter: PlatformAdapter): Promise<Running> {
  const controller = new AbortController();
  const received: InboundMessage[] = [];
  let listening: (port: number) => void = () => undefined;
  const bound = new Promise<number>((resolve) => {
    listening = resolve;
  });
  const running = adapter.startInbound!(
    (message) => {
      received.push(message);
    },
    controller.signal,
    (line) => {
      const match = new RegExp(`listening on ${HOST}:(\\d+)`).exec(line);
      if (match) listening(Number(match[1]));
    },
  );
  return {
    port: await bound,
    received,
    stop: async () => {
      controller.abort();
      await running;
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-webhook-pairing-"));
  sent = [];
  vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`http://${HOST}:`)) return realFetch(input, init);
    sent.push({ url, body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ ok: true, messages: [{ id: "out-1" }] }), { status: 200 });
  }) as typeof fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

for (const channel of channels) {
  describe(`${channel.adapter.id} pairing for an unknown sender`, () => {
    let running: Running;

    function post(sender: string, messageId: string, text: string, signed: boolean): Promise<Response> {
      const body = channel.body(sender, messageId, text);
      return fetch(`http://${HOST}:${running.port}${channel.path}`, {
        method: "POST",
        headers: channel.headers(body, signed),
        body,
      });
    }

    /** Waits for the one pairing message to the owner and returns the code in it. */
    async function pairingCode(): Promise<string> {
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const match = new RegExp(`Pairing code for ${channel.adapter.id} sender ${STRANGER}: ([A-Z2-9]{6})\\.`).exec(sent[0].body);
      return match?.[1] ?? "";
    }

    beforeEach(async () => {
      restoreEnv = setEnv({ ...channel.env, OMC_HOME: join(dir, "home") });
      running = await start(channel.adapter);
    });

    afterEach(async () => {
      await running.stop();
      restoreEnv();
    });

    it("answers an unsigned request with 401 and runs nothing", async () => {
      const response = await post(STRANGER, "unsigned-1", TEXT, false);
      expect(response.status).toBe(401);
      expect(running.received).toHaveLength(0);
      expect(sent).toHaveLength(0);
      expect(existsSync(pairingPaths(channel.adapter.id).pendingFile)).toBe(false);
    });

    it("sends an unknown signed sender a pairing code to the owner, and the text goes nowhere", async () => {
      const response = await post(STRANGER, "stranger-1", TEXT, true);
      expect(response.status).toBe(200);
      expect(running.received).toHaveLength(0);
      const code = await pairingCode();
      expect(code).toMatch(/^[A-Z2-9]{6}$/);
      expect(sent[0].url + sent[0].body).toContain(OWNER_CHAT);
      expect(sent[0].body).not.toContain(TEXT);
      expect(existsSync(pairingPaths(channel.adapter.id).pendingFile)).toBe(true);
    });

    it("lets the sender through after the owner approves the code", async () => {
      await post(STRANGER, "stranger-2", TEXT, true);
      const code = await pairingCode();
      expect(approvePairing(channel.adapter.id, code)).toEqual({ ok: true, senderId: STRANGER });
      const response = await post(STRANGER, "stranger-3", "hello again", true);
      expect(response.status).toBe(200);
      expect(running.received).toEqual([expect.objectContaining({ platform: channel.adapter.id, senderId: STRANGER, text: "hello again" })]);
      expect(sent).toHaveLength(1);
    });

    it("hands a listed sender's text to the handler and sends no pairing message", async () => {
      const response = await post(LISTED, "listed-1", "fix the bug", true);
      expect(response.status).toBe(200);
      expect(running.received).toEqual([expect.objectContaining({ senderId: LISTED, text: "fix the bug" })]);
      expect(sent).toHaveLength(0);
    });
  });
}

describe("whatsapp-cloud pairing names no file of an unknown sender", () => {
  let running: Running;

  beforeEach(async () => {
    restoreEnv = setEnv({ ...channels[1].env, OMC_HOME: join(dir, "home") });
    running = await start(whatsAppCloudAdapter);
  });

  afterEach(async () => {
    await running.stop();
    restoreEnv();
  });

  it("fetches no media of an image from an unknown sender and sends only the pairing message", async () => {
    const image = { id: "media-1", mime_type: "image/jpeg", caption: "look" };
    const body = JSON.stringify(waEnvelope([{ from: STRANGER, id: "img-1", type: "image", image }]));
    const response = await fetch(`http://${HOST}:${running.port}${WHATSAPP_CLOUD_PATH}`, {
      method: "POST",
      headers: channels[1].headers(body, true),
      body,
    });
    expect(response.status).toBe(200);
    expect(running.received).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].url).toMatch(/\/messages$/);
    expect(sent.some((call) => /media-1|lookaside/.test(call.url))).toBe(false);
    expect(sent[0].body).not.toContain("look");
  });
});
