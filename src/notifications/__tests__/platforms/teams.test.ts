import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import { deferredMediaOf } from "../../platforms/deferred-media.js";
import { BotKeys } from "../../platforms/teams-auth.js";
import {
  normalizeTeamsActivity,
  renderTeamsMedia,
  sendTeams,
  splitForTeams,
  type TeamsMediaOptions,
  TEAMS_MAX_TEXT_CHARS,
  TeamsReferenceStore,
  teamsAdapter,
  teamsBeforePrompt,
  teamsRoute,
  teamsSettings,
} from "../../platforms/teams.js";
import { startWebhookChannel, type WebhookChannel } from "../../platforms/webhook-channel.js";
import { getGlobalOmcStatePath } from "../../../utils/paths.js";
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

interface Harness {
  port: number;
  received: InboundMessage[];
}

async function serve(
  store: TeamsReferenceStore,
  options: { requireMention?: boolean; allowed?: (senderId: string) => boolean; homeChannel?: string } = {},
): Promise<Harness> {
  const received: InboundMessage[] = [];
  const channel = await startWebhookChannel({
    route: teamsRoute({
      appId: APP,
      tenantId: TENANT,
      keys: new BotKeys(jwksUrl),
      store,
      requireMention: options.requireMention,
      allowed: options.allowed ?? (() => true),
      homeChannel: options.homeChannel,
    }),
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

  it("does not store a conversation reference for a sender outside the gate", async () => {
    const store = new TeamsReferenceStore(join(dir, "gate-ref.json"));
    const harness = await serve(store, { allowed: () => false });
    expect((await post(harness.port, directActivity(), signToken(validClaims()))).status).toBe(200);
    expect(harness.received).toHaveLength(0);
    expect(store.get("a:dm-1")).toBeUndefined();
  });

  it("answers 500 when a refused sender's home reference cannot be saved", async () => {
    const store = new TeamsReferenceStore(join(dir, "gate-fail.json"));
    vi.spyOn(store, "remember").mockImplementation(() => {
      throw new Error("disk full");
    });
    const harness = await serve(store, { allowed: () => false, homeChannel: "a:dm-1" });
    expect((await post(harness.port, directActivity(), signToken(validClaims()))).status).toBe(500);
    expect(harness.received).toHaveLength(0);
    expect(store.get("a:dm-1")).toBeUndefined();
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

  it("reads OMC_TEAMS_REQUIRE_MENTION: only 0 and false switch the mention rule off", async () => {
    expect(teamsSettings({}).requireMention).toBe(true);
    expect(teamsSettings({ OMC_TEAMS_REQUIRE_MENTION: "0" }).requireMention).toBe(false);
    expect(teamsSettings({ OMC_TEAMS_REQUIRE_MENTION: " False " }).requireMention).toBe(false);
    expect(teamsSettings({ OMC_TEAMS_REQUIRE_MENTION: "1" }).requireMention).toBe(true);

    const channel = directActivity({ conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT } });
    const token = signToken(validClaims());
    const strict = await serve(new TeamsReferenceStore(join(dir, "mention-1.json")), {
      requireMention: teamsSettings({}).requireMention,
    });
    expect((await post(strict.port, channel, token)).status).toBe(200);
    expect(strict.received).toHaveLength(0);

    const relaxed = await serve(new TeamsReferenceStore(join(dir, "mention-2.json")), {
      requireMention: teamsSettings({ OMC_TEAMS_REQUIRE_MENTION: "0" }).requireMention,
    });
    expect((await post(relaxed.port, channel, token)).status).toBe(200);
    expect(relaxed.received.map((message) => message.text)).toEqual(["hello bot"]);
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

  it("turns a card submit into the decision word in a channel, where no mention is needed", () => {
    const submit = directActivity({
      text: undefined,
      value: { omcDecision: "approve" },
      replyToId: "bot-msg-1",
      conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT },
    });
    const decoded = normalizeTeamsActivity(submit as never, TENANT, true);
    expect(decoded?.message).toMatchObject({ chat: "19:chan@thread.tacv2", text: "approve", replyTo: "bot-msg-1" });
  });
});

describe("teams attachments", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const PDF = Buffer.from("%PDF-1.7\n%fake\n");
  const OGG = Buffer.from("OggS\0fake-voice");
  const mediaEnv = { ...teamsEnv, OMC_CHANNEL_MEDIA: "1" };
  const imageOnService = { contentType: "image/png", contentUrl: `${SERVICE}v3/attachments/1/views/original`, name: "shot.png" };
  const sharedPdf = {
    contentType: "application/vnd.microsoft.teams.file.download.info",
    name: "notes.pdf",
    content: { downloadUrl: "https://contoso.sharepoint.example/notes.pdf", fileType: "pdf" },
  };
  /** Folder of message act-att in chat a:dm-1, as teamsFolderName names it. */
  const FOLDER = "a_dm-1-act-att";
  type Fetched = { url: string; authorization: string | undefined };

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

  /** Runs the body and returns every request that left this process, other than the local test server. */
  async function watchExternalFetches(run: () => Promise<void>): Promise<string[]> {
    const real = globalThis.fetch;
    const external: string[] = [];
    vi.stubGlobal("fetch", (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith("http://127.0.0.1")) external.push(String(url));
      return real(url, init);
    });
    try {
      await run();
    } finally {
      vi.unstubAllGlobals();
    }
    return external;
  }

  function downloadFetch(calls: Fetched[], failing = false): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("login.microsoftonline.com")) {
        return new Response(JSON.stringify({ access_token: "bot-token", expires_in: 3600 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: target, authorization: headers.Authorization });
      if (failing) return new Response("failed", { status: 500 });
      if (target.endsWith(".pdf")) return new Response(PDF, { status: 200 });
      if (target.endsWith(".ogg")) return new Response(OGG, { status: 200 });
      return new Response(PNG, { status: 200 });
    }) as typeof fetch;
  }

  function renderOptions(inbox: string, calls: Fetched[], overrides: Partial<TeamsMediaOptions> = {}): TeamsMediaOptions {
    return {
      env: mediaEnv,
      fetchImpl: downloadFetch(calls),
      inboxDir: inbox,
      maxBytes: 1024 * 1024,
      allowed: () => true,
      ...overrides,
    };
  }

  /** Parses an activity through the route, as the webhook does, and returns what it hands on. */
  async function parseAll(allowed: () => boolean, body: Record<string, unknown>): Promise<InboundMessage[]> {
    return teamsRoute({
      appId: APP,
      tenantId: TENANT,
      keys: new BotKeys(jwksUrl),
      store: new TeamsReferenceStore(join(dir, "attachments-refs.json")),
      allowed,
    }).parse(JSON.stringify(body));
  }

  async function parseOne(allowed: () => boolean, body: Record<string, unknown>): Promise<InboundMessage> {
    const [message] = await parseAll(allowed, body);
    if (message === undefined) throw new Error("the activity produced no message");
    return message;
  }

  const attached = (attachments: unknown[]) => directActivity({ id: "act-att", text: "", attachments });

  it("drops a sender outside the gate before any file is named or fetched", async () => {
    const external = await watchExternalFetches(async () => {
      await withChannelMedia("1", async () => {
        expect(await parseAll(() => false, attached([imageOnService]))).toEqual([]);
      });
    });
    expect(external).toEqual([]);
  });

  it("logs a message from a sender outside the gate, so the refusal is visible", async () => {
    const lines: string[] = [];
    const route = teamsRoute({
      appId: APP,
      tenantId: TENANT,
      keys: new BotKeys(jwksUrl),
      store: new TeamsReferenceStore(join(dir, "refused-refs.json")),
      allowed: () => false,
      log: (line) => lines.push(line),
    });
    expect(await route.parse(JSON.stringify(directActivity()))).toEqual([]);
    expect(lines).toEqual(["teams message from a sender outside the allow list ignored"]);
  });

  it("accepts an allowed message at once: its files are named as data, and nothing is fetched", async () => {
    let message: InboundMessage | undefined;
    const external = await watchExternalFetches(async () => {
      await withChannelMedia("1", async () => {
        message = await parseOne(() => true, attached([imageOnService, sharedPdf, { contentType: "text/html", content: "<p>x</p>" }]));
      });
    });
    expect(external).toEqual([]);
    expect(message?.text).toBe("[user sent 2 attachment(s)]");
    expect(message && deferredMediaOf(message)).toEqual({
      typed: "",
      files: [
        { name: "shot.png", mime: "image/png", url: `${SERVICE}v3/attachments/1/views/original`, bot: true },
        { name: "notes.pdf", url: "https://contoso.sharepoint.example/notes.pdf", bot: false },
      ],
    });
  });

  it("answers 200 to a media message without fetching its files", async () => {
    const harness = await serve(new TeamsReferenceStore(join(dir, "ack.json")));
    const token = signToken(validClaims());
    const external = await watchExternalFetches(async () => {
      await withChannelMedia("1", async () => {
        expect((await post(harness.port, attached([imageOnService]), token)).status).toBe(200);
      });
    });
    expect(external).toEqual([]);
    expect(harness.received.map((message) => message.text)).toEqual(["[user sent 1 attachment(s)]"]);
  });

  it("keeps no file list when OMC_CHANNEL_MEDIA is off", async () => {
    const message = await withChannelMedia(undefined, () =>
      parseOne(() => true, directActivity({ id: "act-off", attachments: [imageOnService] })),
    );
    expect(deferredMediaOf(message)).toBeUndefined();
    expect(message.text).toBe("hello bot");
  });

  it("fetches the image with the bot token only from the service host and the PDF without it", async () => {
    const inbox = mkdtempSync(join(dir, "render-"));
    const calls: Fetched[] = [];
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([imageOnService, sharedPdf])));
    expect(await renderTeamsMedia(message, renderOptions(inbox, calls))).toBe(true);
    expect(calls.map((call) => call.authorization)).toEqual(["Bearer bot-token", undefined]);
    expect(message.text).toBe(
      `[user sent 2 attachment(s)] [attachment: ${join(inbox, FOLDER, "shot.png")}] [attachment: ${join(inbox, FOLDER, "notes.pdf")}]`,
    );
    expect(readFileSync(join(inbox, FOLDER, "shot.png"))).toEqual(PNG);
  });

  it("never sends the bot token to a link on another host", async () => {
    const inbox = mkdtempSync(join(dir, "foreign-"));
    const foreign = { contentType: "image/png", contentUrl: "https://files.example.net/pic.png", name: "pic.png" };
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([foreign])));
    expect(deferredMediaOf(message)?.files[0].bot).toBe(false);
    const calls: Fetched[] = [];
    await renderTeamsMedia(message, renderOptions(inbox, calls));
    expect(calls).toEqual([{ url: "https://files.example.net/pic.png", authorization: undefined }]);
  });

  it("does not fetch the files of a sender that left the allow list before the message is handled", async () => {
    const inbox = mkdtempSync(join(dir, "left-"));
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([imageOnService])));
    const calls: Fetched[] = [];
    const external = await watchExternalFetches(async () => {
      expect(await renderTeamsMedia(message, renderOptions(inbox, calls, { allowed: () => false }))).toBe(false);
    });
    expect(calls).toEqual([]);
    expect(external).toEqual([]);
  });

  it("renders a redelivered message once: its marker keeps the parts and no file is fetched again", async () => {
    const inbox = mkdtempSync(join(dir, "dedupe-"));
    const original = await withChannelMedia("1", () => parseOne(() => true, attached([imageOnService])));
    // The durable queue stores the message as JSON, so each delivery works on a copy.
    const first = JSON.parse(JSON.stringify(original)) as InboundMessage;
    const firstCalls: Fetched[] = [];
    await renderTeamsMedia(first, renderOptions(inbox, firstCalls));
    const second = JSON.parse(JSON.stringify(original)) as InboundMessage;
    const secondCalls: Fetched[] = [];
    await renderTeamsMedia(second, renderOptions(inbox, secondCalls));
    expect(firstCalls).toHaveLength(1);
    expect(secondCalls).toEqual([]);
    expect(second.text).toBe(first.text);
    expect(readdirSync(join(inbox, FOLDER))).toEqual(expect.arrayContaining(["shot.png", ".rendered.json"]));
  });

  it("transcribes audio into a voice part and keeps no audio file", async () => {
    const inbox = mkdtempSync(join(dir, "voice-"));
    const voice = { contentType: "audio/ogg", contentUrl: `${SERVICE}v3/attachments/3/views/original`, name: "voice.ogg" };
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([voice])));
    const calls: Fetched[] = [];
    await renderTeamsMedia(message, renderOptions(inbox, calls, { transcribe: async () => "hi there" }));
    expect(message.text).toBe("[voice] hi there");
    expect(readdirSync(join(inbox, FOLDER))).toEqual([".rendered.json"]);
  });

  /** A body that never ends. `state` counts the chunks pulled and records whether the reader cancelled it. */
  function endless(state: { pulls: number; canceled: boolean }): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        state.pulls += 1;
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        state.canceled = true;
      },
    });
  }

  /** Answers the bot token request as usual and every download with the response `answer` builds. */
  function bodyFetch(answer: () => Response): typeof fetch {
    return (async (url: string | URL | Request) => {
      if (String(url).includes("login.microsoftonline.com")) {
        return new Response(JSON.stringify({ access_token: "bot-token", expires_in: 3600 }), { status: 200 });
      }
      return answer();
    }) as typeof fetch;
  }

  /** Runs the adapter's own beforePrompt hook, which reads the process environment and the global fetch, as the queue does. */
  async function throughAdapter<T>(home: string, calls: Fetched[], run: () => Promise<T>): Promise<T> {
    const overrides: Record<string, string> = {
      ...teamsEnv,
      OMC_TEAMS_ALLOWED_USERS: `${TENANT}:aad-1`,
      OMC_CHANNEL_MEDIA: "1",
      OMC_HOME: home,
    };
    const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    vi.stubGlobal("fetch", downloadFetch(calls));
    try {
      return await run();
    } finally {
      vi.unstubAllGlobals();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it("stops reading a download at the limit, cancels its body and keeps no partial file", async () => {
    const inbox = mkdtempSync(join(dir, "limit-"));
    const large = { contentType: "image/png", contentUrl: `${SERVICE}v3/attachments/4/views/original`, name: "big.png" };
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([large])));
    const state = { pulls: 0, canceled: false };
    const fetchImpl = bodyFetch(() => new Response(endless(state), { status: 200 }));
    await renderTeamsMedia(message, renderOptions(inbox, [], { maxBytes: 8, fetchImpl }));
    expect(message.text).toBe("[user sent 1 attachment(s)] [attachment: skipped: too large (limit 8)]");
    expect(state.canceled).toBe(true);
    expect(state.pulls).toBeLessThan(10);
    expect(existsSync(join(inbox, FOLDER, "big.png"))).toBe(false);
  });

  it("refuses a download whose declared length is over the limit, before reading its body", async () => {
    const inbox = mkdtempSync(join(dir, "declared-"));
    const declared = { contentType: "image/png", contentUrl: `${SERVICE}v3/attachments/5/views/original`, name: "declared.png" };
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([declared])));
    const fetchImpl = bodyFetch(() => new Response(new Uint8Array(4), { status: 200, headers: { "content-length": "100" } }));
    await renderTeamsMedia(message, renderOptions(inbox, [], { maxBytes: 8, fetchImpl }));
    expect(message.text).toBe("[user sent 1 attachment(s)] [attachment: skipped: too large (limit 8)]");
    expect(existsSync(join(inbox, FOLDER, "declared.png"))).toBe(false);
  });

  it("fetches the files of a handled message in the adapter's beforePrompt hook and stores them in the inbox", async () => {
    const home = mkdtempSync(join(dir, "adapter-home-"));
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([imageOnService])));
    const calls: Fetched[] = [];
    await throughAdapter(home, calls, async () => {
      expect(await teamsAdapter.beforePrompt!(message)).toBe(true);
      const file = join(getGlobalOmcStatePath("notify", "teams-inbox"), FOLDER, "shot.png");
      expect(message.text).toBe(`[user sent 1 attachment(s)] [attachment: ${file}]`);
      expect(readFileSync(file)).toEqual(PNG);
    });
    expect(calls.map((call) => call.url)).toContain(imageOnService.contentUrl);
  });

  it("keeps the message and marks a failed download as unavailable", async () => {
    const inbox = mkdtempSync(join(dir, "failed-"));
    const message = await withChannelMedia("1", () => parseOne(() => true, attached([imageOnService])));
    expect(await renderTeamsMedia(message, renderOptions(inbox, [], { fetchImpl: downloadFetch([], true) }))).toBe(true);
    expect(message.text).toBe("[user sent 1 attachment(s)] [attachment: unavailable]");
  });

  it("keeps the typed text and fetches nothing when OMC_CHANNEL_MEDIA is off at handling time", async () => {
    const inbox = mkdtempSync(join(dir, "off-"));
    const message = await withChannelMedia("1", () =>
      parseOne(() => true, directActivity({ id: "act-typed", attachments: [imageOnService] })),
    );
    const calls: Fetched[] = [];
    await renderTeamsMedia(message, renderOptions(inbox, calls, { env: teamsEnv }));
    expect(message.text).toBe("hello bot");
    expect(calls).toEqual([]);
  });
});
