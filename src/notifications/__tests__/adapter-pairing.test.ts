import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clickclackAdapter } from "../platforms/clickclack.js";
import { requestPairing } from "../platforms/pairing.js";
import { senderAllowed } from "../platforms/inbound.js";
import type { InboundHandler } from "../platforms/registry.js";
import { nostrAdapter } from "../platforms/nostr.js";
import { nip04Encrypt, schnorrPublicKey, signNostrEvent } from "../platforms/nostr-crypto.js";
import { synologyChatAdapter } from "../platforms/synology-chat.js";
import { sendTeams, teamsAdapter, teamsReferenceStore } from "../platforms/teams.js";
import { tlonAdapter } from "../platforms/tlon.js";
import { pairRefusedSender, serveWebhookUntil } from "../platforms/webhook-channel.js";
import { startFakeWsServer, waitFor, type FakeWsServer } from "./platforms/ws-fake.js";

vi.mock("../platforms/pairing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platforms/pairing.js")>()),
  requestPairing: vi.fn(async () => undefined),
}));

vi.mock("../platforms/inbound.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platforms/inbound.js")>()),
  senderAllowed: vi.fn(() => false),
}));

// The webhook channel is replaced by a capture: the adapter's startInbound returns at once with the options it built.
vi.mock("../platforms/webhook-channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platforms/webhook-channel.js")>()),
  serveWebhookUntil: vi.fn(async () => undefined),
}));

type ChannelOptions = Parameters<typeof serveWebhookUntil>[0];

let omcHome: string;
const servers: FakeWsServer[] = [];

beforeEach(() => {
  omcHome = mkdtempSync(join(tmpdir(), "omc-adapter-pairing-"));
  vi.stubEnv("OMC_HOME", omcHome);
  vi.clearAllMocks();
  vi.mocked(senderAllowed).mockImplementation(() => false);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  rmSync(omcHome, { recursive: true, force: true });
});

/** The pairing hook fires after a dynamic import, so a negative assertion lets that import settle first. */
const settlePairing = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** Starts a webhook adapter and returns the options its channel was given. */
async function captureChannel(start: (signal: AbortSignal) => Promise<void>): Promise<ChannelOptions> {
  await start(new AbortController().signal);
  const calls = vi.mocked(serveWebhookUntil).mock.calls;
  return calls[calls.length - 1][0];
}

/** What the webhook channel does with one verified body: parse, then the sender gate, then the handler. */
async function deliver(options: ChannelOptions, body: string, onMessage: InboundHandler): Promise<void> {
  for (const message of await options.route.parse(body)) {
    if (!options.allowed(message)) {
      options.refused?.(message.senderId);
      continue;
    }
    onMessage(message);
  }
}

describe("Synology Chat: a refused sender", () => {
  beforeEach(() => {
    vi.stubEnv("OMC_SYNOLOGY_CHAT_TOKEN", "syn-token-test");
  });

  const body = (userId: string, text: string): string =>
    new URLSearchParams({ token: "syn-token-test", user_id: userId, post_id: `post-${text}`, text, username: "Eve" }).toString();

  it("starts one pairing request for an unknown sender and passes no text on", async () => {
    const options = await captureChannel((signal) => synologyChatAdapter.startInbound!(vi.fn(), signal, () => undefined));
    const onMessage = vi.fn();
    await deliver(options, body("42", "secret text"), onMessage);
    await vi.waitFor(() => expect(requestPairing).toHaveBeenCalledTimes(1));
    expect(requestPairing).toHaveBeenCalledWith(synologyChatAdapter, "42");
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("gives a listed sender its text and no pairing request", async () => {
    vi.mocked(senderAllowed).mockImplementation((platform, senderId) => platform === "synology-chat" && senderId === "42");
    const options = await captureChannel((signal) => synologyChatAdapter.startInbound!(vi.fn(), signal, () => undefined));
    const onMessage = vi.fn();
    await deliver(options, body("42", "hi"), onMessage);
    await settlePairing();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0][0]).toMatchObject({ platform: "synology-chat", senderId: "42", text: "hi" });
    expect(requestPairing).not.toHaveBeenCalled();
  });
});

describe("Teams: a refused sender", () => {
  const TENANT = "tenant-1";
  const SENDER = `${TENANT}:aad-eve`;
  const HOME = "19:chat@thread.v2";
  const SERVICE_URL = "https://smba.trafficmanager.net/emea/";

  beforeEach(() => {
    vi.stubEnv("OMC_TEAMS_APP_ID", "app-test");
    vi.stubEnv("OMC_TEAMS_APP_PASSWORD", "password-test");
    vi.stubEnv("OMC_TEAMS_TENANT_ID", TENANT);
    vi.stubEnv("OMC_TEAMS_HOME_CHANNEL", HOME);
  });

  const activity = (overrides: Record<string, unknown> = {}): string =>
    JSON.stringify({
      type: "message",
      id: "act-1",
      text: "hello",
      serviceUrl: SERVICE_URL,
      from: { id: "29:eve", aadObjectId: "aad-eve", name: "Eve" },
      recipient: { id: "28:bot" },
      conversation: { id: HOME, conversationType: "personal", tenantId: TENANT },
      channelData: { tenant: { id: TENANT } },
      ...overrides,
    });

  it("starts one pairing request for an unknown sender and passes no text on", async () => {
    const options = await captureChannel((signal) => teamsAdapter.startInbound!(vi.fn(), signal, () => undefined));
    const onMessage = vi.fn();
    await deliver(options, activity(), onMessage);
    await vi.waitFor(() => expect(requestPairing).toHaveBeenCalledTimes(1));
    expect(requestPairing).toHaveBeenCalledWith(teamsAdapter, SENDER);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("fetches no file of a refused sender's activity", async () => {
    vi.stubEnv("OMC_CHANNEL_MEDIA", "1");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const options = await captureChannel((signal) => teamsAdapter.startInbound!(vi.fn(), signal, () => undefined));
    const onMessage = vi.fn();
    const withImage = activity({
      attachments: [{ contentType: "image/png", contentUrl: "https://smba.trafficmanager.net/emea/shot.png", name: "shot.png" }],
    });
    await deliver(options, withImage, onMessage);
    await vi.waitFor(() => expect(requestPairing).toHaveBeenCalledTimes(1));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("starts no pairing request for the bot's own activity", async () => {
    const options = await captureChannel((signal) => teamsAdapter.startInbound!(vi.fn(), signal, () => undefined));
    const onMessage = vi.fn();
    await deliver(options, activity({ from: { id: "28:bot", aadObjectId: "aad-bot" } }), onMessage);
    await settlePairing();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("gives a listed sender its message and no pairing request", async () => {
    vi.mocked(senderAllowed).mockImplementation((platform, senderId) => platform === "teams" && senderId === SENDER);
    const options = await captureChannel((signal) => teamsAdapter.startInbound!(vi.fn(), signal, () => undefined));
    const onMessage = vi.fn();
    await deliver(options, activity(), onMessage);
    await settlePairing();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0][0]).toMatchObject({ platform: "teams", senderId: SENDER, text: "hello" });
    expect(requestPairing).not.toHaveBeenCalled();
  });

  it("with an empty sender list, keeps the home conversation reference so the pairing code is delivered there", async () => {
    const options = await captureChannel((signal) => teamsAdapter.startInbound!(vi.fn(), signal, () => undefined));
    await deliver(options, activity(), vi.fn());
    await vi.waitFor(() => expect(requestPairing).toHaveBeenCalledTimes(1));
    expect(teamsReferenceStore().get(HOME)).toEqual({ serviceUrl: SERVICE_URL, conversationId: HOME, activityId: "act-1" });

    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("login.microsoftonline.com")
        ? new Response(JSON.stringify({ access_token: "bot-token", expires_in: 3600 }), { status: 200 })
        : new Response(JSON.stringify({ id: "reply-1" }), { status: 200 }),
    );
    const result = await sendTeams(
      { event: "ask-user-question", sessionId: "pairing", message: "Pairing code: ABC234", timestamp: "2026-12-31T00:00:00.000Z" },
      process.env,
      fetchImpl as unknown as typeof fetch,
      teamsReferenceStore(),
    );
    expect(result).toEqual({ platform: "teams", success: true, messageId: "reply-1" });
    expect(fetchImpl).toHaveBeenCalledWith(
      `${SERVICE_URL}v3/conversations/${encodeURIComponent(HOME)}/activities`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("keeps no conversation reference for a refused sender outside the home conversation", async () => {
    const other = "19:other@thread.v2";
    const options = await captureChannel((signal) => teamsAdapter.startInbound!(vi.fn(), signal, () => undefined));
    await deliver(options, activity({ conversation: { id: other, conversationType: "personal", tenantId: TENANT } }), vi.fn());
    await vi.waitFor(() => expect(requestPairing).toHaveBeenCalledTimes(1));
    expect(teamsReferenceStore().get(other)).toBeUndefined();
    expect(teamsReferenceStore().get(HOME)).toBeUndefined();
  });
});

describe("ClickClack: a refused sender", () => {
  const BOT = "clk-bot";

  beforeEach(() => {
    vi.stubEnv("OMC_CLICKCLACK_TOKEN", "clk-token-test");
    vi.stubEnv("OMC_CLICKCLACK_WORKSPACE", "ws-1");
    vi.stubEnv("OMC_CLICKCLACK_BOT_USER_ID", BOT);
    vi.mocked(senderAllowed).mockImplementation((platform, senderId) => platform === "clickclack" && senderId === "clk-ok");
  });

  /** A realtime message.created event, as the ClickClack socket sends it. */
  const event = (author: string, body: string): string =>
    JSON.stringify({
      type: "message.created",
      payload: {
        message: { id: `msg-${body}`, body, author_id: author, channel_id: "chan-1", author: { display_name: author } },
      },
    });

  /**
   * Runs the adapter against a fake socket that sends `frames` in order on connect. The frames end with a listed sender's
   * message, so once `onMessage` has it, every earlier frame has been handled; the adapter is then stopped.
   */
  async function runSocket(frames: string[], onMessage: InboundHandler): Promise<void> {
    const socket = await startFakeWsServer({
      onConnect: (connection) => {
        for (const frame of frames) connection.send(frame);
      },
    });
    servers.push(socket);
    vi.stubEnv("OMC_CLICKCLACK_URL", `http://127.0.0.1:${socket.port}`);
    const controller = new AbortController();
    const run = clickclackAdapter.startInbound!(onMessage, controller.signal, () => undefined);
    await waitFor(() => vi.mocked(onMessage).mock.calls.length === 1);
    await settlePairing();
    controller.abort();
    await run;
  }

  it("starts one pairing request for an unknown sender and passes no text on", async () => {
    const onMessage = vi.fn();
    await runSocket([event("clk-eve", "secret text"), event("clk-ok", "hi")], onMessage);
    expect(requestPairing).toHaveBeenCalledTimes(1);
    expect(requestPairing).toHaveBeenCalledWith(clickclackAdapter, "clk-eve");
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0][0]).toMatchObject({ platform: "clickclack", senderId: "clk-ok", text: "hi" });
  });

  it("starts no pairing request for the bot's own message", async () => {
    const onMessage = vi.fn();
    await runSocket([event(BOT, "mine"), event("clk-ok", "hi")], onMessage);
    expect(requestPairing).not.toHaveBeenCalled();
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("starts no pairing request without the bot's id, which its own messages need to be told apart", async () => {
    vi.stubEnv("OMC_CLICKCLACK_BOT_USER_ID", "");
    const onMessage = vi.fn();
    await runSocket([event(BOT, "mine"), event("clk-ok", "hi")], onMessage);
    expect(requestPairing).not.toHaveBeenCalled();
    expect(onMessage).toHaveBeenCalledTimes(1);
  });
});

describe("Pairing send failure", () => {
  it("logs the reason when the pairing message is not sent", async () => {
    vi.mocked(requestPairing).mockResolvedValueOnce({ platform: "teams", success: false, error: "Teams send failed: HTTP 403" });
    const log = vi.fn();
    pairRefusedSender(teamsAdapter, log)("sender-1");
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("WARN: teams pairing send failed: Teams send failed: HTTP 403"));
  });
});

describe("Nostr: a refused sender", () => {
  const bobSecret = Buffer.from("22".repeat(32), "hex");
  const aliceSecret = Buffer.from("11".repeat(32), "hex");
  const carolSecret = Buffer.from("33".repeat(32), "hex");
  const bobPub = schnorrPublicKey(bobSecret).toString("hex");
  const alicePub = schnorrPublicKey(aliceSecret).toString("hex");
  const carolPub = schnorrPublicKey(carolSecret).toString("hex");
  const EOSE = JSON.stringify(["EOSE", "omc-dm"]);

  /** A direct message event from `secret` to `to`, signed by `secret`, as a relay frame. */
  const frame = (secret: Buffer, text: string, to: string = bobPub): string => {
    const event = signNostrEvent(
      { created_at: Math.floor(Date.now() / 1000), kind: 4, tags: [["p", to]], content: nip04Encrypt(text, secret, to) },
      secret,
    );
    return JSON.stringify(["EVENT", "omc-dm", event]);
  };

  beforeEach(() => {
    vi.stubEnv("OMC_NOSTR_PRIVATE_KEY", bobSecret.toString("hex"));
  });

  async function startRelay(frames: string[]): Promise<FakeWsServer> {
    const relay = await startFakeWsServer({
      onConnect: (connection) => {
        for (const text of frames) connection.send(text);
      },
    });
    servers.push(relay);
    return relay;
  }

  it("starts one pairing request for a live unknown sender, not for history or the bot's own message", async () => {
    const relay = await startRelay([
      frame(carolSecret, "old, replayed on connect"),
      EOSE,
      frame(bobSecret, "note to self"),
      frame(aliceSecret, "hi bob"),
      frame(carolSecret, "hello from carol"),
    ]);
    vi.stubEnv("OMC_NOSTR_RELAYS", relay.url);
    vi.mocked(senderAllowed).mockImplementation((platform, senderId) => platform === "nostr" && senderId === alicePub);
    const controller = new AbortController();
    const onMessage = vi.fn();
    const run = nostrAdapter.startInbound!(onMessage, controller.signal, () => undefined);
    await waitFor(() => vi.mocked(requestPairing).mock.calls.length === 1 && onMessage.mock.calls.length === 1);
    controller.abort();
    await run;
    expect(requestPairing).toHaveBeenCalledTimes(1);
    expect(requestPairing).toHaveBeenCalledWith(nostrAdapter, carolPub);
    expect(onMessage.mock.calls.map(([message]) => (message as { text: string }).text)).toEqual(["hi bob"]);
  });

  it("starts one pairing request for one live message that two relays both deliver", async () => {
    const live = frame(carolSecret, "hello from carol");
    const first = await startRelay([EOSE, live]);
    const second = await startRelay([EOSE, live]);
    vi.stubEnv("OMC_NOSTR_RELAYS", `${first.url},${second.url}`);
    const controller = new AbortController();
    const run = nostrAdapter.startInbound!(vi.fn(), controller.signal, () => undefined);
    await waitFor(() => vi.mocked(requestPairing).mock.calls.length === 1);
    await settlePairing();
    controller.abort();
    await run;
    expect(requestPairing).toHaveBeenCalledTimes(1);
    expect(requestPairing).toHaveBeenCalledWith(nostrAdapter, carolPub);
  });
});

describe("Tlon: a refused sender", () => {
  const SHIP = "~zod";
  const SESSION_COOKIE = "urbauth-~zod=session-test";

  beforeEach(() => {
    vi.stubEnv("OMC_TLON_URL", "http://ship.test");
    vi.stubEnv("OMC_TLON_SHIP", SHIP);
    vi.stubEnv("OMC_TLON_CODE", "code-test");
  });

  /** A chat firehose event: `whom` is the partner of the direct message, `author` the ship that wrote it. */
  const diff = (id: string, author: string, text: string, sent: number): Record<string, unknown> => ({
    id,
    whom: author,
    response: { add: { essay: { author, content: [{ inline: [text] }], sent } } },
  });

  /**
   * A fake Eyre channel. `history` is in the stream before the subscription is made; `live(sentAt)` is written after the
   * subscribe action, with `sentAt` the moment the subscription was made. The stream then ends.
   */
  function fakeShip(history: Record<string, unknown>[], live: (sentAt: number) => Record<string, unknown>[]) {
    const encoder = new TextEncoder();
    const eventFrame = (id: number, json: Record<string, unknown>): string =>
      `id: ${id}\ndata: ${JSON.stringify({ id, response: "diff", json })}\n\n`;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        history.forEach((json, index) => controller.enqueue(encoder.encode(eventFrame(index + 1, json))));
      },
    });
    let nextId = history.length;
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/~/login")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "set-cookie": `${SESSION_COOKIE}; Path=/` }),
          arrayBuffer: async () => new ArrayBuffer(0),
        } as unknown as Response;
      }
      if (method === "PUT") {
        const actions = JSON.parse(String(init?.body)) as { action?: string }[];
        if (actions.some((action) => action.action === "subscribe")) {
          for (const json of live(Date.now())) {
            nextId += 1;
            stream.enqueue(encoder.encode(eventFrame(nextId, json)));
          }
          stream.close();
        }
        return new Response(null, { status: 204 });
      }
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
  }

  /** Runs the adapter until its event stream has ended; the stream is then left for the test to stop. */
  async function runUntilStreamEnds(onMessage: InboundHandler, log: (line: string) => void) {
    const controller = new AbortController();
    const run = tlonAdapter.startInbound!(onMessage, controller.signal, log);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("Tlon event stream closed")));
    return async () => {
      controller.abort();
      await run;
    };
  }

  it("starts one pairing request for a live unknown sender and passes no text on", async () => {
    vi.stubGlobal("fetch", fakeShip([], (sentAt) => [diff("~nec/1", "~nec", "secret text", sentAt)]));
    const onMessage = vi.fn();
    const log = vi.fn();
    const stop = await runUntilStreamEnds(onMessage, log);
    await vi.waitFor(() => expect(requestPairing).toHaveBeenCalledTimes(1));
    await stop();
    expect(requestPairing).toHaveBeenCalledWith(tlonAdapter, "~nec");
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("starts no pairing request for a message replayed from history", async () => {
    vi.stubGlobal("fetch", fakeShip([diff("~nec/0", "~nec", "old", 1)], () => []));
    const onMessage = vi.fn();
    const log = vi.fn();
    const stop = await runUntilStreamEnds(onMessage, log);
    await settlePairing();
    await stop();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("starts no pairing request for the ship's own message", async () => {
    vi.stubGlobal("fetch", fakeShip([], (sentAt) => [diff("~zod/1", SHIP, "mine", sentAt)]));
    const onMessage = vi.fn();
    const log = vi.fn();
    const stop = await runUntilStreamEnds(onMessage, log);
    await settlePairing();
    await stop();
    expect(requestPairing).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("gives a listed sender its text and no pairing request", async () => {
    vi.mocked(senderAllowed).mockImplementation((platform, senderId) => platform === "tlon" && senderId === "~nec");
    vi.stubGlobal("fetch", fakeShip([], (sentAt) => [diff("~nec/1", "~nec", "hi", sentAt)]));
    const onMessage = vi.fn();
    const log = vi.fn();
    const stop = await runUntilStreamEnds(onMessage, log);
    await settlePairing();
    await stop();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0][0]).toMatchObject({ platform: "tlon", senderId: "~nec", text: "hi" });
    expect(requestPairing).not.toHaveBeenCalled();
  });
});
