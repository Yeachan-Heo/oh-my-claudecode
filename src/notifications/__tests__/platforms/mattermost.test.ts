import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mattermostReconnectDelayMs,
  mattermostSettings,
  parseChannelPrompts,
  runMattermostInbound,
  sendMattermost,
  type MattermostSettings,
} from "../../platforms/mattermost.js";
import { platformAdapter } from "../../platforms/registry.js";
import { decideAdapterMessage } from "../../platforms/inbound.js";
import { registerMessage, type SessionMapping } from "../../session-registry.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";

const TOKEN = "tk_x";
const SERVER = "https://mm.example";
const BOT = { id: "bot1", username: "hermes" };
const CHANNEL = "c-main";

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "done",
  timestamp: "2026-12-18T00:00:00.000Z",
};

const env = {
  OMC_MATTERMOST_URL: "https://mm.example/",
  OMC_MATTERMOST_TOKEN: TOKEN,
  OMC_MATTERMOST_CHANNEL: "c-notify",
};

function postedEvent(options: {
  id: string;
  message: string;
  channelId?: string;
  userId?: string;
  channelType?: string;
  type?: string;
  rootId?: string;
}): string {
  const post = {
    id: options.id,
    channel_id: options.channelId ?? CHANNEL,
    user_id: options.userId ?? "u-alice",
    message: options.message,
    root_id: options.rootId ?? "",
    type: options.type ?? "",
  };
  return JSON.stringify({
    event: "posted",
    data: { post: JSON.stringify(post), channel_type: options.channelType ?? "O", sender_name: "@alice" },
    broadcast: {},
    seq: 2,
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface FakeEvent {
  data?: unknown;
}

/** A WebSocket stand-in: records the frames the adapter sends and lets the test emit server events. */
class FakeSocket {
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.emit("close", {});
  }

  emit(type: string, event: FakeEvent): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

/** Serves /api/v4/users/me for the token; any other request fails the test. */
function fakeFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url !== `${SERVER}/api/v4/users/me`) throw new Error(`unexpected request ${url}`);
    const authorization = (init?.headers as Record<string, string>).Authorization;
    if (authorization !== `Bearer ${TOKEN}`) return new Response("{}", { status: 401 });
    return new Response(JSON.stringify({ id: BOT.id, username: BOT.username }), { status: 200 });
  }) as unknown as typeof fetch;
}

/** Open the socket and acknowledge the authentication challenge, as the server does. */
function connect(socket: FakeSocket): void {
  socket.emit("open", {});
  socket.emit("message", { data: JSON.stringify({ status: "OK", seq_reply: 1 }) });
}

/** Answers every ping frame with a reply, as the server does for a client ping. */
class PingingSocket extends FakeSocket {
  send(data: string): void {
    super.send(data);
    const frame = JSON.parse(data) as { action?: string; seq: number };
    if (frame.action === "ping") this.emit("message", { data: JSON.stringify({ status: "OK", seq_reply: frame.seq }) });
  }
}

/** A socket whose close request goes nowhere: a half-open connection never reports its end. */
class SilentCloseSocket extends FakeSocket {
  close(): void {
    // The close request is lost; no close event follows.
  }
}

interface RunnerOptions {
  idleMs?: number;
  pingMs?: number;
  socket?: typeof FakeSocket;
  isNotificationReply?: (messageId: string) => boolean;
}

/** Start one inbound run; every connection the adapter opens is recorded in `sockets`. */
function startRunner(settingsOverride: Partial<MattermostSettings> = {}, fetchImpl: typeof fetch = fakeFetch(), options: RunnerOptions = {}) {
  const settings: MattermostSettings = {
    serverUrl: SERVER,
    token: TOKEN,
    channelId: CHANNEL,
    channelPrompts: new Map(),
    ...settingsOverride,
  };
  const sockets: FakeSocket[] = [];
  const controller = new AbortController();
  const received: InboundMessage[] = [];
  const logs: string[] = [];
  const delays: number[] = [];
  const done = runMattermostInbound({
    settings,
    onMessage: (message) => received.push(message),
    signal: controller.signal,
    log: (message) => logs.push(message),
    fetchImpl,
    idleMs: options.idleMs,
    pingMs: options.pingMs,
    isNotificationReply: options.isNotificationReply ?? (() => false),
    sleep: async (ms) => {
      delays.push(ms);
    },
    webSocketImpl: class extends (options.socket ?? FakeSocket) {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
  });
  return { controller, received, logs, delays, sockets, done };
}

describe("mattermost adapter as the daemon starts it", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), ".omc-mattermost-test-"));
    vi.stubEnv("OMC_HOME", root);
    vi.stubEnv("OMC_TEST_REGISTRY_DIR", root);
    vi.stubEnv("OMC_MATTERMOST_URL", SERVER);
    vi.stubEnv("OMC_MATTERMOST_TOKEN", TOKEN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  it("answers a reply to a registered Mattermost notification without a mention, and not one to another platform's message", async () => {
    const registration = { sessionId: "s1", tmuxPaneId: "", tmuxSessionName: "", event: "session-idle" as const, createdAt: new Date().toISOString() };
    expect(registerMessage({ ...registration, platform: "mattermost", messageId: "n1" })).toBe(true);
    expect(registerMessage({ ...registration, platform: "matrix", messageId: "m1" })).toBe(true);

    const sockets: FakeSocket[] = [];
    vi.stubGlobal("fetch", fakeFetch());
    vi.stubGlobal(
      "WebSocket",
      class extends FakeSocket {
        constructor(url: string) {
          super(url);
          sockets.push(this);
        }
      },
    );
    const controller = new AbortController();
    const received: InboundMessage[] = [];
    const done = platformAdapter("mattermost")?.startInbound?.((message) => received.push(message), controller.signal, () => {});
    await waitFor(() => sockets.length === 1);
    connect(sockets[0]);
    sockets[0].emit("message", { data: postedEvent({ id: "p20", message: "yes", rootId: "n1" }) });
    sockets[0].emit("message", { data: postedEvent({ id: "p21", message: "no", rootId: "m1" }) });
    sockets[0].emit("message", { data: postedEvent({ id: "p22", message: "@hermes again", rootId: "m1" }) });
    await waitFor(() => received.length === 2);
    controller.abort();
    await done;

    expect(received.map((message) => message.messageId)).toEqual(["p20", "p22"]);
    expect(received[0]).toMatchObject({ chat: CHANNEL, text: "yes", replyTo: "n1", replyToBot: false });
  });
});

describe("mattermost publish", () => {
  it("posts the message to the notification channel with the bearer token", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 201 }));
    const result = await sendMattermost(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "mattermost", success: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://mm.example/api/v4/posts");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body as string)).toEqual({ channel_id: "c-notify", message: "done" });
  });

  it("gives each post a 10 s request timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fetchImpl = vi.fn(async () => new Response("{}", { status: 201 }));
      await sendMattermost(payload, env, fetchImpl as unknown as typeof fetch);
      expect(timeout).toHaveBeenCalledWith(10_000);
      const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(init.signal).toBeInstanceOf(AbortSignal);
    } finally {
      timeout.mockRestore();
    }
  });

  it("reports a missing channel without posting", async () => {
    const fetchImpl = vi.fn();
    const result = await sendMattermost(payload, { ...env, OMC_MATTERMOST_CHANNEL: "" }, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "mattermost", success: false, error: "OMC_MATTERMOST_CHANNEL is not set" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts a text longer than the post limit as several posts, in order", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 201 }));
    const result = await sendMattermost({ ...payload, message: "x".repeat(20000) }, env, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "mattermost", success: true });
    const messages = fetchImpl.mock.calls.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string).message as string);
    expect(messages).toHaveLength(2);
    expect(messages.every((message) => message.length <= 16000)).toBe(true);
    expect(messages.join("")).toBe("x".repeat(20000));
  });

  it("reports a failed post", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 403 }));
    const result = await sendMattermost(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(result.error).toContain("HTTP 403");
  });

  it("registers the adapter under its id", () => {
    expect(platformAdapter("mattermost")?.id).toBe("mattermost");
  });
});

describe("mattermost settings", () => {
  it("is not configured without a server URL and a token", () => {
    expect(mattermostSettings({})).toBeNull();
    expect(mattermostSettings({ OMC_MATTERMOST_URL: "https://mm.example" })).toBeNull();
  });

  it("strips trailing slashes from the server URL and reads the channel prompts", () => {
    const settings = mattermostSettings({
      OMC_MATTERMOST_URL: "https://mm.example//",
      OMC_MATTERMOST_TOKEN: TOKEN,
      OMC_MATTERMOST_CHANNEL_PROMPTS: JSON.stringify({ [CHANNEL]: "Be brief." }),
    });
    expect(settings?.serverUrl).toBe("https://mm.example");
    expect(settings?.channelPrompts.get(CHANNEL)).toBe("Be brief.");
  });

  it("rejects channel prompts that are not a JSON object of strings", () => {
    expect(() => parseChannelPrompts("{not json")).toThrow("not valid JSON");
    expect(() => parseChannelPrompts("[]")).toThrow("JSON object");
    expect(() => parseChannelPrompts('{"c-main": 3}')).toThrow("JSON object");
  });

  it("doubles the reconnect pause from 2 s and stays at 60 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 9].map(mattermostReconnectDelayMs)).toEqual([
      2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ]);
  });
});

describe("mattermost inbound", () => {
  it("delivers a channel post that mentions the bot, with the mention removed", async () => {
    const run = startRunner();
    await waitFor(() => run.sockets.length === 1);
    expect(run.sockets[0].url).toBe("wss://mm.example/api/v4/websocket");
    connect(run.sockets[0]);
    const auth = JSON.parse(run.sockets[0].sent[0]) as { action: string; data: { token: string } };
    expect(auth).toMatchObject({ action: "authentication_challenge", data: { token: TOKEN } });
    run.sockets[0].emit("message", { data: postedEvent({ id: "p1", message: "@hermes ping" }) });
    await waitFor(() => run.received.length === 1);
    expect(run.received[0]).toMatchObject({
      platform: "mattermost",
      chat: CHANNEL,
      senderId: "u-alice",
      sender: "alice",
      messageId: "p1",
      text: "ping",
      replyToBot: true,
    });
    expect(run.logs).toEqual(["Mattermost WebSocket authenticated"]);
    run.controller.abort();
    await run.done;
  });

  it("does not deliver a channel post without a mention", async () => {
    const run = startRunner();
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", { data: postedEvent({ id: "p2", message: "ping without a mention" }) });
    run.sockets[0].emit("message", { data: postedEvent({ id: "p3", message: "@hermes again" }) });
    await waitFor(() => run.received.length === 1);
    expect(run.received.map((message) => message.messageId)).toEqual(["p3"]);
    run.controller.abort();
    await run.done;
  });

  it("delivers a direct message without a mention", async () => {
    const run = startRunner();
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", {
      data: postedEvent({ id: "p4", message: "hello", channelId: "d-1", channelType: "D" }),
    });
    await waitFor(() => run.received.length === 1);
    expect(run.received[0]).toMatchObject({ chat: "d-1", messageId: "p4", text: "hello" });
    run.controller.abort();
    await run.done;
  });

  it("ignores the bot's own posts and system posts", async () => {
    const run = startRunner();
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", { data: postedEvent({ id: "p5", message: "@hermes echo", userId: BOT.id }) });
    run.sockets[0].emit("message", { data: postedEvent({ id: "p6", message: "@hermes joined", type: "system_join_channel" }) });
    run.sockets[0].emit("message", { data: postedEvent({ id: "p7", message: "@hermes real" }) });
    await waitFor(() => run.received.length === 1);
    expect(run.received.map((message) => message.messageId)).toEqual(["p7"]);
    run.controller.abort();
    await run.done;
  });

  it("appends the channel prompt to the text of that channel", async () => {
    const run = startRunner({ channelPrompts: new Map([[CHANNEL, "Answer  briefly.\n"]]) });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", { data: postedEvent({ id: "p8", message: "@hermes ping" }) });
    await waitFor(() => run.received.length === 1);
    expect(run.received[0].text).toBe("[Channel instructions: Answer briefly.] ping");
    run.controller.abort();
    await run.done;
  });

  it("closes a connection that stays silent past the idle limit, so the loop reconnects", async () => {
    const run = startRunner({}, fakeFetch(), { idleMs: 30 });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    await waitFor(() => run.sockets.length === 2);
    run.controller.abort();
    await run.done;
  });

  it("reconnects after a dropped connection with the first 2 s pause", async () => {
    const run = startRunner();
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("close", {});
    await waitFor(() => run.sockets.length === 2);
    connect(run.sockets[1]);
    run.sockets[1].emit("message", { data: postedEvent({ id: "p9", message: "@hermes back" }) });
    await waitFor(() => run.received.length === 1);
    expect(run.received[0].messageId).toBe("p9");
    expect(run.delays).toEqual([2000]);
    run.controller.abort();
    await run.done;
  });

  it("pings a quiet connection, and the server's replies keep it open", async () => {
    const run = startRunner({}, fakeFetch(), { idleMs: 40, pingMs: 5, socket: PingingSocket });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    await waitFor(() => run.sockets[0].sent.filter((frame) => frame.includes('"action":"ping"')).length >= 3);
    expect(run.sockets).toHaveLength(1);
    run.controller.abort();
    await run.done;
  });

  it("ends a session whose close never comes back, so the idle limit still reconnects", async () => {
    const run = startRunner({}, fakeFetch(), { idleMs: 30, socket: SilentCloseSocket });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    await waitFor(() => run.sockets.length === 2);
    run.controller.abort();
    await run.done;
  });

  it("delivers a reply in the thread of a notification without a mention, with replyTo set", async () => {
    const run = startRunner({}, fakeFetch(), { isNotificationReply: (messageId) => messageId === "n1" });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", { data: postedEvent({ id: "p10", message: "yes", rootId: "n1" }) });
    await waitFor(() => run.received.length === 1);
    expect(run.received[0]).toMatchObject({
      chat: CHANNEL,
      messageId: "p10",
      text: "yes",
      thread: "n1",
      replyTo: "n1",
      replyToBot: false,
    });
    run.controller.abort();
    await run.done;
  });

  it("drops a reply in a thread that is not a notification unless it mentions the bot", async () => {
    const run = startRunner({}, fakeFetch(), { isNotificationReply: (messageId) => messageId === "n1" });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", { data: postedEvent({ id: "p11", message: "yes", rootId: "other" }) });
    run.sockets[0].emit("message", { data: postedEvent({ id: "p12", message: "@hermes again", rootId: "other" }) });
    await waitFor(() => run.received.length === 1);
    expect(run.received.map((message) => message.messageId)).toEqual(["p12"]);
    run.controller.abort();
    await run.done;
  });

  it("keeps the channel prompt off a command and off an answer to a notification", async () => {
    const run = startRunner({ channelPrompts: new Map([[CHANNEL, "Answer briefly."]]) }, fakeFetch(), {
      isNotificationReply: (messageId) => messageId === "n1",
    });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", {
      data: postedEvent({ id: "p13", message: "/stop", channelId: CHANNEL, channelType: "D" }),
    });
    run.sockets[0].emit("message", { data: postedEvent({ id: "p14", message: "yes", rootId: "n1" }) });
    await waitFor(() => run.received.length === 2);
    expect(run.received.map((message) => message.text)).toEqual(["/stop", "yes"]);
    run.controller.abort();
    await run.done;
  });

  it("links a reply to the post sendMattermost returned, up to the listener's decision", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: "root1" }), { status: 201 }));
    const sent = await sendMattermost(payload, env, fetchImpl as unknown as typeof fetch);
    expect(sent).toEqual({ platform: "mattermost", success: true, messageId: "root1" });
    const mapping = { sessionId: "s1" } as unknown as SessionMapping;
    const run = startRunner({}, fakeFetch(), { isNotificationReply: (messageId) => messageId === sent.messageId });
    await waitFor(() => run.sockets.length === 1);
    connect(run.sockets[0]);
    run.sockets[0].emit("message", { data: postedEvent({ id: "p15", message: "approve", rootId: "root1" }) });
    await waitFor(() => run.received.length === 1);
    const decision = decideAdapterMessage(run.received[0], {
      routes: [],
      allowed: () => true,
      firstSeen: () => true,
      lookupReply: (platform, messageId) => (platform === "mattermost" && messageId === sent.messageId ? mapping : null),
      paneOfSession: () => undefined,
    });
    expect(decision).toEqual({ action: "reply", mapping });
    run.controller.abort();
    await run.done;
  });

  it("stops at 401 after one log line and never connects", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const run = startRunner({}, fetchImpl);
    await run.done;
    expect(run.logs).toEqual(["ERROR: Mattermost authentication failed: HTTP 401"]);
    expect(run.sockets).toHaveLength(0);
    expect(run.delays).toEqual([]);
  });

  it("warns and returns without connecting when the runtime has no WebSocket", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const logs: string[] = [];
    vi.stubGlobal("WebSocket", undefined);
    try {
      await runMattermostInbound({
        settings: { serverUrl: SERVER, token: TOKEN, channelPrompts: new Map() },
        onMessage: () => {
          throw new Error("no message expected");
        },
        signal: new AbortController().signal,
        log: (message) => logs.push(message),
        fetchImpl,
        isNotificationReply: () => false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(logs).toEqual(["WARN: WebSocket not available, Mattermost input requires Node 20.10+"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
