import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import { BotKeys } from "../../platforms/teams-auth.js";
import {
  normalizeTeamsActivity,
  sendTeams,
  splitForTeams,
  TEAMS_MAX_TEXT_CHARS,
  TeamsReferenceStore,
  teamsBeforePrompt,
  teamsRoute,
} from "../../platforms/teams.js";
import { startWebhookChannel, type WebhookChannel } from "../../platforms/webhook-channel.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";

const APP = "app-1";
const TENANT = "tenant-1";
const KID = "kid-1";
const SERVICE = "https://smba.example.com/amer/";

let privateKey: KeyObject;
let jwksServer: Server;
let jwksUrl: string;
let dir: string;

beforeAll(async () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  privateKey = pair.privateKey;
  const jwk = pair.publicKey.export({ format: "jwk" });
  jwksServer = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ keys: [{ ...jwk, kid: KID, use: "sig", alg: "RS256" }] }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", () => resolve()));
  jwksUrl = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}/keys`;
  dir = mkdtempSync(join(tmpdir(), "teams-test-"));
});

afterAll(() => {
  jwksServer.close();
  rmSync(dir, { recursive: true, force: true });
});

function signToken(claims: Record<string, unknown>, key: KeyObject = privateKey): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: KID, typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createSign("RSA-SHA256").update(`${header}.${body}`).sign(key).toString("base64url");
  return `${header}.${body}.${signature}`;
}

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://api.botframework.com",
    aud: APP,
    tid: TENANT,
    exp: now + 600,
    nbf: now - 60,
    serviceurl: SERVICE,
    ...overrides,
  };
}

function directActivity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "message",
    id: "act-1",
    text: "hello bot",
    serviceUrl: SERVICE,
    from: { id: "29:user", aadObjectId: "aad-1", name: "Ann" },
    recipient: { id: "28:bot" },
    conversation: { id: "a:dm-1", conversationType: "personal", tenantId: TENANT },
    channelData: { tenant: { id: TENANT } },
    ...overrides,
  };
}

const open: WebhookChannel[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((channel) => channel.close()));
});

async function serve(store: TeamsReferenceStore): Promise<{ port: number; received: InboundMessage[] }> {
  const received: InboundMessage[] = [];
  const channel = await startWebhookChannel({
    route: teamsRoute({ appId: APP, tenantId: TENANT, keys: new BotKeys(jwksUrl), store }),
    host: "127.0.0.1",
    port: 0,
    allowed: () => true,
    onMessage: (message) => {
      received.push(message);
    },
    log: () => undefined,
  });
  open.push(channel);
  return { port: channel.port, received };
}

function post(port: number, body: unknown, token: string | null): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return fetch(`http://127.0.0.1:${port}/api/messages`, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("teams inbound", () => {
  it("refuses a request without a bearer token with 401", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "a.json")));
    expect((await post(harness.port, directActivity(), null)).status).toBe(401);
    expect(harness.received).toHaveLength(0);
  });

  it("refuses a token signed by another key with 401", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "b.json")));
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect((await post(harness.port, directActivity(), signToken(validClaims(), other))).status).toBe(401);
    expect(harness.received).toHaveLength(0);
  });

  it("refuses a token for another audience, an expired token, and a foreign service url", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "c.json")));
    const now = Math.floor(Date.now() / 1000);
    expect((await post(harness.port, directActivity(), signToken(validClaims({ aud: "other-app" })))).status).toBe(401);
    expect((await post(harness.port, directActivity(), signToken(validClaims({ exp: now - 1000 })))).status).toBe(401);
    expect(
      (await post(harness.port, directActivity(), signToken(validClaims({ serviceurl: "https://evil.example/" })))).status,
    ).toBe(401);
    expect(harness.received).toHaveLength(0);
  });

  it("accepts a direct message once and keeps its conversation reference", async () => {
    const store = new TeamsReferenceStore(join(dir, "d.json"));
    const harness = await serve(store);
    const token = signToken(validClaims());
    expect((await post(harness.port, directActivity(), token)).status).toBe(200);
    expect((await post(harness.port, directActivity(), token)).status).toBe(200);
    expect(harness.received).toEqual([
      { platform: "teams", chat: "a:dm-1", senderId: "tenant-1:aad-1", sender: "Ann", messageId: "act-1", text: "hello bot" },
    ]);
    expect(store.get("a:dm-1")).toEqual({ serviceUrl: SERVICE, conversationId: "a:dm-1", activityId: "act-1" });
  });

  it("answers 400 for an activity of another tenant", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "e.json")));
    const foreign = directActivity({ channelData: { tenant: { id: "tenant-x" } } });
    expect((await post(harness.port, foreign, signToken(validClaims()))).status).toBe(400);
    expect(harness.received).toHaveLength(0);
  });

  it("ignores a group message without a mention and delivers a mentioned one without the mention text", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "f.json")));
    const token = signToken(validClaims());
    const group = (text: string, entities: unknown[]) =>
      directActivity({
        id: "act-g",
        text,
        entities,
        conversation: { id: "a:group-1;messageid=123", conversationType: "channel", tenantId: TENANT },
      });
    expect((await post(harness.port, group("hi all", []), token)).status).toBe(200);
    expect(harness.received).toHaveLength(0);
    const mention = [{ type: "mention", mentioned: { id: "28:bot" } }];
    expect((await post(harness.port, group("<at>Bot</at> ping", mention), token)).status).toBe(200);
    expect(harness.received).toEqual([
      { platform: "teams", chat: "a:group-1", senderId: "tenant-1:aad-1", sender: "Ann", messageId: "act-g", text: "ping" },
    ]);
  });

  it("ignores the bot's own messages", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "g.json")));
    const own = directActivity({ from: { id: "28:bot", name: "Bot" } });
    expect((await post(harness.port, own, signToken(validClaims()))).status).toBe(200);
    expect(harness.received).toHaveLength(0);
  });

  it("normalizes a non-message activity to nothing", () => {
    expect(normalizeTeamsActivity(directActivity({ type: "conversationUpdate" }) as never, TENANT)).toBeNull();
  });
});

function fakeFetch(calls: Array<{ url: string; init: RequestInit }>, activityStatus = 201): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("login.microsoftonline.com")) {
      return new Response(JSON.stringify({ access_token: "bot-token", expires_in: 3600 }), { status: 200 });
    }
    calls.push({ url: target, init: init ?? {} });
    return new Response("{}", { status: activityStatus });
  }) as typeof fetch;
}

const teamsEnv = {
  OMC_TEAMS_APP_ID: APP,
  OMC_TEAMS_APP_PASSWORD: "bot-secret",
  OMC_TEAMS_TENANT_ID: TENANT,
  OMC_TEAMS_HOME_CHANNEL: "a:dm-1",
};

describe("teams outbound and hooks", () => {
  it("posts the notification as a reply in the stored conversation", async () => {
    const store = new TeamsReferenceStore(join(dir, "out-1.json"));
    store.remember("a:dm-1", { serviceUrl: SERVICE, conversationId: "a:dm-1", activityId: "act-1" });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await sendTeams({ event: "session-stop", sessionId: "s", message: "done" } as never, teamsEnv, fakeFetch(calls), store);
    expect(result).toEqual({ platform: "teams", success: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://smba.example.com/amer/v3/conversations/${encodeURIComponent("a:dm-1")}/activities`);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer bot-token");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ type: "message", text: "done", replyToId: "act-1" });
  });

  it("fails clearly without a conversation reference or on a refused activity", async () => {
    const empty = new TeamsReferenceStore(join(dir, "out-2.json"));
    const none = await sendTeams({ event: "session-stop", sessionId: "s", message: "x" } as never, teamsEnv, fakeFetch([]), empty);
    expect(none.success).toBe(false);
    expect(none.error).toContain("conversation reference");

    const store = new TeamsReferenceStore(join(dir, "out-3.json"));
    store.remember("a:dm-1", { serviceUrl: SERVICE, conversationId: "a:dm-1", activityId: "act-1" });
    const refused = await sendTeams(
      { event: "session-stop", sessionId: "s", message: "x" } as never,
      teamsEnv,
      fakeFetch([], 403),
      store,
    );
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("HTTP 403");
  });

  it("cuts long text into parts within the activity limit", () => {
    const parts = splitForTeams("a".repeat(TEAMS_MAX_TEXT_CHARS + 5));
    expect(parts).toHaveLength(2);
    expect(parts.every((part) => Array.from(part).length <= TEAMS_MAX_TEXT_CHARS)).toBe(true);
  });

  it("sends a typing indicator before a prompt", async () => {
    const store = new TeamsReferenceStore(join(dir, "out-4.json"));
    store.remember("a:dm-1", { serviceUrl: SERVICE, conversationId: "a:dm-1", activityId: "act-1" });
    const message: InboundMessage = { platform: "teams", chat: "a:dm-1", senderId: "t:a", sender: "A", messageId: "m", text: "x" };
    const typing: Array<{ url: string; init: RequestInit }> = [];
    expect(await teamsBeforePrompt(message, teamsEnv, fakeFetch(typing), store)).toBe(true);
    expect(JSON.parse(String(typing[0].init.body))).toEqual({ type: "typing" });
  });

  it("stores references across reads and writes", () => {
    const store = new TeamsReferenceStore(join(dir, "nested", "refs.json"));
    expect(store.get("a:x")).toBeUndefined();
    store.remember("a:x", { serviceUrl: SERVICE, conversationId: "a:x", activityId: "1" });
    expect(new TeamsReferenceStore(join(dir, "nested", "refs.json")).get("a:x")?.activityId).toBe("1");
  });
});

describe("teams registration", () => {
  it("registers the adapter behind OMC_TEAMS=1 with durable inbound", () => {
    expect(platformAdapter("teams")?.durableInbound).toBe(true);
    expect(isAdapterActivated("teams", { OMC_TEAMS: "1" })).toBe(true);
    expect(isAdapterActivated("teams", {})).toBe(false);
  });
});

describe("teams gaps: health, mention switch, approval card", () => {
  it("answers GET /health with 200 ok", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "health.json")));
    const response = await fetch(`http://127.0.0.1:${harness.port}/health`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("accepts a channel message without a mention only when OMC_TEAMS_REQUIRE_MENTION is off", () => {
    const channel = directActivity({ conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT } });
    expect(normalizeTeamsActivity(channel as never, TENANT)).toBeNull();
    expect(normalizeTeamsActivity(channel as never, TENANT, false)?.message.text).toBe("hello bot");
  });

  it("sends an approval request as an Adaptive Card with approve and deny actions and returns the activity id", async () => {
    const store = new TeamsReferenceStore(join(dir, "card-1.json"));
    store.remember("a:dm-1", { serviceUrl: SERVICE, conversationId: "a:dm-1", activityId: "act-1" });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const base = fakeFetch(calls);
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/v3/conversations/")) {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ id: "bot-msg-1" }), { status: 201 });
      }
      return base(url, init);
    }) as typeof fetch;
    const result = await sendTeams(
      {
        event: "approval-request",
        sessionId: "s",
        message: "Run run-1 wants to continue",
        approval: { runsRoot: "/runs", runId: "run-1", activationId: "act-1" },
      } as never,
      teamsEnv,
      fetchImpl,
      store,
    );
    expect(result).toEqual({ platform: "teams", success: true, messageId: "bot-msg-1" });
    const sent = JSON.parse(String(calls[0].init.body)) as { attachments: Array<{ contentType: string; content: { actions: Array<{ type: string; data: unknown }> } }> };
    expect(sent.attachments[0].contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(sent.attachments[0].content.actions.map((action) => action.type)).toEqual(["Action.Submit", "Action.Submit"]);
    expect(sent.attachments[0].content.actions.map((action) => action.data)).toEqual([{ omcDecision: "approve" }, { omcDecision: "deny" }]);
  });

  it("turns a card submit into the decision word, replying to the card's activity", () => {
    const submit = directActivity({ text: undefined, value: { omcDecision: "approve" }, replyToId: "bot-msg-1" });
    const decoded = normalizeTeamsActivity(submit as never, TENANT);
    expect(decoded?.message).toMatchObject({ text: "approve", replyTo: "bot-msg-1" });
  });
});

describe("teams attachments", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const PDF = Buffer.from("%PDF-1.7\n%fake\n");
  const bot = { get: async () => "bot-token" };

  async function withChannelMedia<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const saved = process.env.OMC_CHANNEL_MEDIA;
    if (value === undefined) delete process.env.OMC_CHANNEL_MEDIA;
    else process.env.OMC_CHANNEL_MEDIA = value;
    try {
      return await run();
    } finally {
      if (saved === undefined) delete process.env.OMC_CHANNEL_MEDIA;
      else process.env.OMC_CHANNEL_MEDIA = saved;
    }
  }

  function attachmentRoute(inbox: string, calls: Array<{ url: string; authorization: string | undefined }>) {
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), authorization: headers.Authorization });
      return new Response(String(url).endsWith(".pdf") ? PDF : PNG, { status: 200 });
    }) as typeof fetch;
    return teamsRoute({
      appId: APP,
      tenantId: TENANT,
      keys: new BotKeys(jwksUrl),
      store: new TeamsReferenceStore(join(inbox, "refs.json")),
      attachments: { inboxDir: inbox, botToken: bot, fetchImpl },
    });
  }

  it("saves inline images and shared files through the media classifier, with the bot token only for the service host", async () => {
    const inbox = mkdtempSync(join(dir, "teams-inbox-"));
    const calls: Array<{ url: string; authorization: string | undefined }> = [];
    const body = directActivity({
      attachments: [
        { contentType: "image/png", contentUrl: `${SERVICE}v3/attachments/1/views/original`, name: "shot.png" },
        {
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "notes.pdf",
          content: { downloadUrl: "https://contoso.sharepoint.example/notes.pdf", fileType: "pdf" },
        },
        { contentType: "text/html", content: "<p>not a file</p>" },
      ],
    });
    const messages = await withChannelMedia("1", async () => (await attachmentRoute(inbox, calls).parse(JSON.stringify(body))) as InboundMessage[]);
    expect(messages.map((message) => message.text)).toEqual([
      `hello bot [attachment: ${join(inbox, "act-1", "shot.png")}] [attachment: ${join(inbox, "act-1", "notes.pdf")}]`,
    ]);
    expect(calls.map((call) => call.authorization)).toEqual(["Bearer bot-token", undefined]);
    expect(readFileSync(join(inbox, "act-1", "shot.png"))).toEqual(PNG);
  });

  it("fetches nothing and keeps the plain text when OMC_CHANNEL_MEDIA is off", async () => {
    const inbox = mkdtempSync(join(dir, "teams-off-"));
    const calls: Array<{ url: string; authorization: string | undefined }> = [];
    const body = directActivity({
      attachments: [{ contentType: "image/png", contentUrl: `${SERVICE}v3/attachments/2/views/original`, name: "off.png" }],
    });
    const messages = await withChannelMedia(undefined, async () => (await attachmentRoute(inbox, calls).parse(JSON.stringify(body))) as InboundMessage[]);
    expect(messages.map((message) => message.text)).toEqual(["hello bot"]);
    expect(calls).toHaveLength(0);
  });
});
