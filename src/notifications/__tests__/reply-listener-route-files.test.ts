import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EventEmitter } from "node:events";
import type { ReplyListenerDaemonConfig, ReplyListenerState } from "../reply-listener.js";
import type { SessionMapping } from "../session-registry.js";

// One fake Telegram host: the Bot API answers from `updates` and `files`, and every request is recorded.
const telegram = vi.hoisted(() => ({
  updates: [] as unknown[],
  files: {} as Record<string, Buffer>,
  calls: [] as Array<{ path: string; body: string }>,
  // When set, a sendMessage request fails: the listener must go on.
  failSends: false,
  // When set, the getMe request fails: the bot account cannot be read.
  meFails: false,
}));

// The Discord REST host and CDN: the channel messages, the posted replies and the files by URL.
const discord = vi.hoisted(() => ({
  messages: [] as unknown[],
  posts: [] as string[],
  fileRequests: [] as string[],
  files: {} as Record<string, Buffer>,
}));

let project = "";

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: vi.fn((options: { path: string }, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { write(chunk: string | Buffer): boolean; destroy(): void; end(): void };
      const chunks: Buffer[] = [];
      req.write = (chunk: string | Buffer) => {
        chunks.push(Buffer.from(chunk));
        return true;
      };
      req.destroy = () => {};
      req.end = () => {
        setImmediate(() => {
          telegram.calls.push({ path: options.path, body: Buffer.concat(chunks).toString("utf8") });
          if (telegram.failSends && options.path.includes("/sendMessage")) {
            req.emit("error", new Error("send failed"));
            return;
          }
          const res = new EventEmitter() as EventEmitter & { statusCode?: number; resume(): void };
          res.statusCode = telegram.meFails && options.path.includes("/getMe") ? 500 : 200;
          res.resume = () => {};
          callback(res);
          res.emit("data", telegramAnswer(options.path));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

const mockSendToPane = vi.fn((_paneId: string, _text: string, _enter: boolean) => true);
vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  providerRunningInPane: vi.fn(() => true),
  capturePaneContent: () => "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n",
  sendToPane: (paneId: string, text: string, enter: boolean) => mockSendToPane(paneId, text, enter),
  sendToPaneOutcome: (paneId: string, text: string, enter: boolean) =>
    mockSendToPane(paneId, text, enter) ? "delivered" : "not_attempted",
}));

// The pane's directory is the project: a route saves its files there. Other tmux calls answer nothing, so no socket lock is taken.
const mockTmuxExec = vi.fn((args: string[], _options?: unknown) => (args.includes("#{pane_current_path}") ? project : ""));
vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: (args: string[], options?: unknown) => mockTmuxExec(args, options),
}));

type ReplyModule = typeof import("../reply-listener.js");
type RegistryModule = typeof import("../session-registry.js");
type RouterModule = typeof import("../inbound-router.js");

let base: string;
let reply: ReplyModule;
let registry: RegistryModule;
let router: RouterModule;
let saved: Record<string, string | undefined>;

const TG_USER = "42";
const DISCORD_USER = "100000000000000001";
const DISCORD_CDN = "https://cdn.discordapp.com/attachments/1";
const SAVED_KEYS = [
  "OMC_HOME",
  "CLAUDE_CONFIG_DIR",
  "HOME",
  "USERPROFILE",
  "OMC_REPLY_DEBOUNCE_MS",
  "OMC_CHANNEL_MEDIA",
  "OMC_REPLY_ROUTES",
  "OMC_CHANNELS_OPS",
] as const;
// A PNG, a PDF-free MP4 and an unknown file, each starting with the bytes its type needs.
const PNG_FILE = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("PNG-BYTES")]);
const MP4_FILE = Buffer.from("\0\0\0\x18ftypmp42MP4-BYTES");
const UNKNOWN_FILE = Buffer.from("garbage!");

/** What the Telegram host answers a path with: a file's bytes, or the JSON of the Bot API method. */
function telegramAnswer(path: string): Buffer {
  if (path.includes("/file/bot")) return telegram.files[path.slice(path.indexOf("files/"))] ?? Buffer.alloc(0);
  if (path.includes("/getFile")) {
    const fileId = new URL(path, "https://api.telegram.org").searchParams.get("file_id") ?? "";
    return Buffer.from(JSON.stringify({ ok: true, result: { file_path: `files/${fileId}` } }));
  }
  if (path.includes("/getUpdates")) return Buffer.from(JSON.stringify({ ok: true, result: telegram.updates }));
  if (path.includes("/getMe")) return Buffer.from(JSON.stringify({ ok: true, result: { id: 999, username: "omcbot" } }));
  return Buffer.from(JSON.stringify({ ok: true, result: { message_id: 1 } }));
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

/** The Discord host: the channel answers with the messages, the posts are recorded, the CDN answers with the files. */
function stubDiscord(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "https://discord.com/api/v10/users/@me") return json({ id: "BOT1" });
      if (url.startsWith("https://cdn.discordapp.com/")) {
        discord.fileRequests.push(url);
        return new Response(discord.files[url] ?? "", { status: 200 });
      }
      if (url.includes("/messages") && method === "POST") {
        discord.posts.push(String(init?.body ?? ""));
        return json({ id: "posted" });
      }
      if (url.includes("/messages") && method === "GET") return json(discord.messages);
      return json({ ok: true });
    }),
  );
}

function daemonState(): ReplyListenerState {
  return {
    isRunning: true,
    pid: null,
    startedAt: null,
    lastPollAt: null,
    telegramLastUpdateId: null,
    discordLastMessageId: null,
    messagesInjected: 0,
    errors: 0,
  };
}

function telegramConfig(routes?: ReplyListenerDaemonConfig["routes"]): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    includePrefix: true,
    maxMessageLength: 500,
    rateLimitPerMinute: 60,
    pollIntervalMs: 10,
    telegramBotToken: "tg-token",
    telegramChatId: "-100",
    authorizedTelegramUserIds: [TG_USER],
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: [],
    routes,
  };
}

function discordConfig(routes?: ReplyListenerDaemonConfig["routes"], maxMessageLength = 500): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    includePrefix: true,
    maxMessageLength,
    rateLimitPerMinute: 60,
    pollIntervalMs: 10,
    discordBotToken: "discord-token",
    discordChannelId: "C1",
    authorizedDiscordUserIds: [DISCORD_USER],
    authorizedSlackUserIds: [],
    routes,
  };
}

/** A Telegram update of the chat -100, sent by user 42 unless `extra` says otherwise. */
function tgUpdate(id: number, extra: Record<string, unknown> = {}): unknown {
  return {
    update_id: id,
    message: {
      message_id: id,
      chat: { id: -100, type: "supergroup" },
      from: { id: 42, first_name: "Ana" },
      date: Math.floor(Date.now() / 1000),
      ...extra,
    },
  };
}

/** Photo sizes as the Bot API sends them: the last one is the largest, and the one taken. */
function photoSizes(unique: string, fileId: string): unknown[] {
  return [
    { file_id: `${fileId}-small`, file_unique_id: `${unique}-s`, file_size: 4 },
    { file_id: fileId, file_unique_id: unique, file_size: 9 },
  ];
}

function telegramRoutes(routes: Array<Record<string, unknown>>): ReplyListenerDaemonConfig["routes"] {
  return router.parseReplyRoutes(routes.map((route) => ({ platform: "telegram", chat: "-100", allowFrom: [TG_USER], ...route })));
}

function discordMessage(id: string, referenceId: string | null, content: string, attachments: unknown[]): unknown {
  return {
    id,
    author: { id: DISCORD_USER, username: "ana" },
    content,
    ...(referenceId === null ? {} : { message_reference: { message_id: referenceId } }),
    attachments,
  };
}

function registerReference(messageId: string): void {
  registry.registerMessage({
    platform: "telegram",
    messageId,
    sessionId: `session-${messageId}`,
    tmuxPaneId: "%42",
    tmuxSessionName: "main",
    event: "session-idle",
    createdAt: new Date().toISOString(),
    projectPath: project,
  } satisfies SessionMapping);
}

async function pollTelegramOnce(config: ReplyListenerDaemonConfig, state: ReplyListenerState): Promise<void> {
  await reply.pollTelegram(config, state, new reply.RateLimiter(60));
  await reply.deliverRoutedMessages(config, state, new reply.RateLimiter(60));
}

/** The texts typed into the pane, in order. */
function sentTexts(): string[] {
  return mockSendToPane.mock.calls.map((call) => String(call[1]));
}

/** The refusals sent to Telegram: the sendMessage requests whose text names a file that was not taken. */
function telegramRefusals(): string[] {
  return telegram.calls
    .filter((call) => call.path.includes("/sendMessage"))
    .map((call) => (JSON.parse(call.body) as { text: string }).text)
    .filter((text) => text.startsWith("File not taken"));
}

/** The refusals sent to Discord: the posted replies whose content names a file that was not taken. */
function discordRefusals(): string[] {
  return discord.posts
    .map((body) => (JSON.parse(body) as { content: string }).content)
    .filter((text) => text.startsWith("File not taken"));
}

function telegramFileRequests(): string[] {
  return telegram.calls.filter((call) => call.path.includes("/file/bot")).map((call) => call.path);
}

const UNKNOWN_REFUSAL = "File not taken: this type is not supported. Send an image, MP4, PDF, text or Office file.";
const UNROUTED_REFUSAL = "File not taken: reply to a message from OMC, or set up a chat route.";

const SLACK_USER = "U0123456789";
const SLACK_BOT_USER = "UBOTUSER01";
/** The Slack Web API: each posted message and each auth.test read is recorded; other methods answer ok. */
const slack = { posts: [] as Array<{ channel: string; text: string }>, authReads: 0 };

// The Slack Socket Mode socket is the transport: a fake that the test drives frame by frame.
class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== listener));
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function stubSlackApi(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://slack.com/api/chat.postMessage") {
        slack.posts.push(JSON.parse(String(init?.body)) as { channel: string; text: string });
        return json({ ok: true, ts: "1700000099.000001" });
      }
      if (url === "https://slack.com/api/auth.test") {
        slack.authReads++;
        return json({ ok: true, user_id: SLACK_BOT_USER });
      }
      return json({ ok: true, url: "wss://slack.test/socket" });
    }),
  );
}

/**
 * Runs the daemon's poll loop with one Slack channel on the fake socket, hands it the events in order, runs `check`, then
 * shuts the loop down through its SIGTERM handler.
 */
async function withSlackLoop(channelId: string, events: unknown[], check: () => Promise<void>): Promise<void> {
  writeFileSync(
    join(base, "claude", ".omc-config.json"),
    JSON.stringify({
      notifications: {
        enabled: true,
        "slack-bot": { enabled: true, appToken: "xapp-test", botToken: "xoxb-test", channelId },
        reply: { enabled: true, authorizedSlackUserIds: [SLACK_USER], pollIntervalMs: 10 },
      },
    }),
  );
  stubSlackApi();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  FakeWebSocket.instances.length = 0;
  slack.posts.length = 0;
  slack.authReads = 0;
  const onSpy = vi.spyOn(process, "on");
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

  const loop = reply.pollLoop();
  try {
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1), { timeout: 10_000 });
    const socket = FakeWebSocket.instances[0];
    socket.emit("open");
    socket.emit("message", { data: JSON.stringify({ type: "hello" }) });
    events.forEach((event, index) =>
      socket.emit("message", { data: JSON.stringify({ type: "events_api", envelope_id: `E${index}`, payload: { event } }) }),
    );
    await check();
  } finally {
    await vi.waitFor(() => expect(onSpy.mock.calls.some(([signal]) => signal === "SIGTERM")).toBe(true), { timeout: 10_000 });
    const shutdown = onSpy.mock.calls.find(([signal]) => signal === "SIGTERM")?.[1] as (() => void) | undefined;
    shutdown?.();
    await loop;
    for (const [signal, listener] of onSpy.mock.calls) {
      if (signal === "SIGTERM" || signal === "SIGINT") process.removeListener(signal, listener as () => void);
    }
    onSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

/** The refusals among the texts posted to Slack. */
function slackRefusals(): string[] {
  return slack.posts.map((post) => post.text).filter((text) => text.startsWith("File not taken"));
}

beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(homedir(), "omc-route-files-")));
  project = join(base, "project");
  const claudeDir = join(base, "claude");
  mkdirSync(project, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  saved = Object.fromEntries(SAVED_KEYS.map((key) => [key, process.env[key]]));
  process.env.OMC_HOME = join(base, "omc");
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  // The routing batcher reads its debounce once, when the first routed message arrives.
  process.env.OMC_REPLY_DEBOUNCE_MS = "0";
  reply = await import("../reply-listener.js");
  registry = await import("../session-registry.js");
  router = await import("../inbound-router.js");
});

beforeEach(() => {
  delete process.env.OMC_REPLY_ROUTES;
  delete process.env.OMC_CHANNELS_OPS;
  process.env.OMC_CHANNEL_MEDIA = "1";
  mockSendToPane.mockClear();
  telegram.updates = [];
  telegram.files = {};
  telegram.calls = [];
  telegram.failSends = false;
  telegram.meFails = false;
  discord.messages = [];
  discord.posts = [];
  discord.fileRequests = [];
  discord.files = {};
  reply.resetBotIdentitiesForTests();
  stubDiscord();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  for (const key of SAVED_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

describe("a Telegram file on a chat route is saved to the project inbox", () => {
  it("saves a photo and names its path in the text sent to the pane", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/F101"] = PNG_FILE;
    telegram.updates = [tgUpdate(101, { caption: "zobacz", photo: photoSizes("PH101", "F101") })];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "always" }])), daemonState());

    const path = join(project, ".omc", "inbox", "101", "PH101.jpg");
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain(`[attachment: ${path}]`);
    expect(readFileSync(path)).toEqual(PNG_FILE);
    expect(mockSendToPane.mock.calls[0][0]).toBe("%7");
  });

  it("saves an MP4 video and names its path", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/V102"] = MP4_FILE;
    telegram.updates = [tgUpdate(102, { caption: "film", video: { file_id: "V102", file_unique_id: "VU102", file_size: 30 } })];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "always" }])), daemonState());

    const path = join(project, ".omc", "inbox", "102", "VU102.mp4");
    expect(sentTexts()[0]).toContain(`[attachment: ${path}]`);
    expect(readFileSync(path)).toEqual(MP4_FILE);
  });

  it("gives one path per photo of an album and keeps the caption of the photo that has it", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/A201"] = PNG_FILE;
    telegram.files["files/A202"] = PNG_FILE;
    telegram.files["files/A203"] = PNG_FILE;
    telegram.updates = [
      tgUpdate(201, { media_group_id: "G201", photo: photoSizes("AL201", "A201") }),
      tgUpdate(202, { media_group_id: "G201", caption: "zobacz album", photo: photoSizes("AL202", "A202") }),
      tgUpdate(203, { media_group_id: "G201", photo: photoSizes("AL203", "A203") }),
    ];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "always" }])), daemonState());

    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain("zobacz album");
    for (const unique of ["AL201", "AL202", "AL203"]) {
      const path = join(project, ".omc", "inbox", "201", `${unique}.jpg`);
      expect(sentTexts()[0]).toContain(`[attachment: ${path}]`);
      expect(existsSync(path)).toBe(true);
    }
    expect(telegramFileRequests()).toHaveLength(3);
  });

  it("keeps a whole path when the sender's text is longer than the length limit", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/F203"] = PNG_FILE;
    telegram.updates = [tgUpdate(203, { caption: "x".repeat(60), photo: photoSizes("PH203", "F203") })];
    const config = { ...telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "always" }])), maxMessageLength: 20 };

    await pollTelegramOnce(config, daemonState());

    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain(`[attachment: ${join(project, ".omc", "inbox", "203", "PH203.jpg")}]`);
  });

  it("does not download a file from a sender outside allowFrom", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/F204"] = PNG_FILE;
    telegram.updates = [tgUpdate(204, { caption: "zobacz", photo: photoSizes("PH204", "F204") })];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, allowFrom: ["99"], activation: "always" }])), daemonState());

    expect(telegramFileRequests()).toEqual([]);
    expect(sentTexts()).toEqual([]);
    expect(telegramRefusals()).toEqual([]);
  });

  it("leaves audio out of a route: nothing is downloaded and the text says [attachment: omitted]", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/A205"] = Buffer.from("OggS-VOICE");
    telegram.updates = [
      tgUpdate(205, { caption: "hola", document: { file_id: "A205", file_unique_id: "AU205", file_name: "voice.ogg", mime_type: "audio/ogg", file_size: 10 } }),
    ];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "always" }])), daemonState());

    expect(telegramFileRequests()).toEqual([]);
    expect(sentTexts()[0]).toContain("hola");
    expect(sentTexts()[0]).toContain("[attachment: omitted]");
    expect(sentTexts()[0]).not.toContain("[voice");
  });

  it("moves on past a photo on a route with no pane, and delivers a later reply to the session", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    registerReference("9301");
    telegram.files["files/F301"] = PNG_FILE;
    telegram.updates = [
      tgUpdate(301, { caption: "zobacz", photo: photoSizes("PH301", "F301") }),
      tgUpdate(302, { text: "fix it", reply_to_message: { message_id: 9301, chat: { id: -100 }, from: { id: 999 } } }),
    ];
    const state = daemonState();

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { session: "no-such-session" }, activation: "always" }])), state);

    expect(telegramFileRequests()).toEqual([]);
    expect(state.telegramLastUpdateId).toBe(302);
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain("fix it");
  });

  it("names a file of an unknown type to the sender once, and still routes the message", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/B206"] = UNKNOWN_FILE;
    telegram.updates = [tgUpdate(206, { caption: "zobacz", document: { file_id: "B206", file_unique_id: "BU206", file_name: "blob.bin", file_size: 8 } })];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "always" }])), daemonState());

    expect(telegramRefusals()).toEqual([UNKNOWN_REFUSAL]);
    expect(sentTexts()[0]).toContain("[attachment: type not recognized]");
  });

  it("sends no refusal on a mention route for a message that does not name the bot", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    telegram.files["files/B207"] = UNKNOWN_FILE;
    telegram.updates = [tgUpdate(207, { caption: "zobacz", document: { file_id: "B207", file_unique_id: "BU207", file_name: "blob.bin", file_size: 8 } })];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "mention" }])), daemonState());

    expect(telegramRefusals()).toEqual([]);
    expect(sentTexts()).toEqual([]);
  });

  it("sends no download and no refusal when OMC_CHANNEL_MEDIA is off", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    delete process.env.OMC_CHANNEL_MEDIA;
    telegram.files["files/F208"] = PNG_FILE;
    telegram.updates = [tgUpdate(208, { caption: "zobacz", photo: photoSizes("PH208", "F208") })];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { pane: "%7" }, activation: "always" }])), daemonState());

    expect(telegramFileRequests()).toEqual([]);
    expect(telegramRefusals()).toEqual([]);
    expect(existsSync(join(project, ".omc", "inbox", "208"))).toBe(false);
  });
});

describe("a file in a reply to a notification that is not taken gets a refusal", () => {
  it("names an unknown file type once and still injects the reply", async () => {
    registerReference("9401");
    telegram.files["files/B401"] = UNKNOWN_FILE;
    telegram.updates = [
      tgUpdate(401, {
        caption: "see",
        reply_to_message: { message_id: 9401, chat: { id: -100 }, from: { id: 999 } },
        document: { file_id: "B401", file_unique_id: "BU401", file_name: "blob.bin", file_size: 8 },
      }),
    ];

    await pollTelegramOnce(telegramConfig(), daemonState());

    expect(telegramRefusals()).toEqual([UNKNOWN_REFUSAL]);
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain("[attachment: type not recognized]");
  });

  it("still injects the reply when the refusal cannot be sent", async () => {
    registerReference("9402");
    telegram.failSends = true;
    telegram.files["files/B402"] = UNKNOWN_FILE;
    telegram.updates = [
      tgUpdate(402, {
        caption: "see",
        reply_to_message: { message_id: 9402, chat: { id: -100 }, from: { id: 999 } },
        document: { file_id: "B402", file_unique_id: "BU402", file_name: "blob.bin", file_size: 8 },
      }),
    ];

    await pollTelegramOnce(telegramConfig(), daemonState());

    expect(telegramRefusals()).toEqual([UNKNOWN_REFUSAL]);
    expect(sentTexts()).toHaveLength(1);
  });
});

describe("a Discord file on a chat route is saved to the project inbox", () => {
  it("saves a photo and names its path in the text sent to the pane", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    const url = `${DISCORD_CDN}/A501/shot.png`;
    discord.files[url] = PNG_FILE;
    discord.messages = [
      discordMessage("1000000000000000501", null, "zobacz", [{ id: "A501", filename: "shot.png", size: PNG_FILE.length, url, content_type: "image/png" }]),
    ];
    const config = discordConfig(router.parseReplyRoutes([{ platform: "discord-bot", chat: "C1", target: { pane: "%7" }, allowFrom: [DISCORD_USER], activation: "always" }]));
    const state = daemonState();

    await reply.pollDiscord(config, state, new reply.RateLimiter(60));
    await reply.deliverRoutedMessages(config, state, new reply.RateLimiter(60));

    const path = join(project, ".omc", "inbox", "1000000000000000501", "shot.png");
    expect(sentTexts()[0]).toContain(`[attachment: ${path}]`);
    expect(readFileSync(path)).toEqual(PNG_FILE);
    expect(discord.fileRequests).toEqual([url]);
  });

  it("names an unknown file type to the sender once", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    const url = `${DISCORD_CDN}/A502/blob.bin`;
    discord.files[url] = UNKNOWN_FILE;
    discord.messages = [
      discordMessage("1000000000000000502", null, "zobacz", [{ id: "A502", filename: "blob.bin", size: UNKNOWN_FILE.length, url, content_type: "application/octet-stream" }]),
    ];
    const config = discordConfig(router.parseReplyRoutes([{ platform: "discord-bot", chat: "C1", target: { pane: "%7" }, allowFrom: [DISCORD_USER], activation: "always" }]));
    const state = daemonState();

    await reply.pollDiscord(config, state, new reply.RateLimiter(60));
    await reply.deliverRoutedMessages(config, state, new reply.RateLimiter(60));

    expect(discordRefusals()).toEqual([UNKNOWN_REFUSAL]);
    expect(sentTexts()[0]).toContain("[attachment: type not recognized]");
  });
});

describe("a file that no route or reply takes is refused when the bot is addressed", () => {
  const TG_PHOTO_CAPTION_MENTION = [{ type: "mention", offset: 0, length: 7 }];

  it("refuses a photo sent in a private chat with the bot", async () => {
    telegram.updates = [
      tgUpdate(601, { chat: { id: 42, type: "private" }, from: { id: 42, first_name: "Ana" }, photo: photoSizes("PH601", "F601") }),
    ];
    const state = daemonState();

    await pollTelegramOnce({ ...telegramConfig(), telegramChatId: "42" }, state);

    expect(telegramRefusals()).toEqual([UNROUTED_REFUSAL]);
    expect(sentTexts()).toEqual([]);
    expect(state.telegramLastUpdateId).toBe(601);
  });

  it("refuses a photo in a group whose caption names the bot", async () => {
    telegram.updates = [
      tgUpdate(602, { caption: "@omcbot zobacz", caption_entities: TG_PHOTO_CAPTION_MENTION, photo: photoSizes("PH602", "F602") }),
    ];

    await pollTelegramOnce(telegramConfig(), daemonState());

    expect(telegramRefusals()).toEqual([UNROUTED_REFUSAL]);
    expect(sentTexts()).toEqual([]);
  });

  it("refuses nothing for a photo in a group that does not name the bot, and downloads nothing", async () => {
    telegram.updates = [tgUpdate(603, { caption: "zobacz", photo: photoSizes("PH603", "F603") })];

    await pollTelegramOnce(telegramConfig(), daemonState());

    expect(telegramRefusals()).toEqual([]);
    expect(telegramFileRequests()).toEqual([]);
    expect(sentTexts()).toEqual([]);
  });

  it("refuses nothing, and reads no bot account, while OMC_CHANNEL_MEDIA is off", async () => {
    delete process.env.OMC_CHANNEL_MEDIA;
    telegram.updates = [
      tgUpdate(604, { caption: "@omcbot zobacz", caption_entities: TG_PHOTO_CAPTION_MENTION, photo: photoSizes("PH604", "F604") }),
    ];

    await pollTelegramOnce(telegramConfig(), daemonState());

    expect(telegramRefusals()).toEqual([]);
    expect(telegram.calls.filter((call) => call.path.includes("/getMe"))).toEqual([]);
  });

  it("refuses nothing when the bot account cannot be read, and the cursor still moves on", async () => {
    telegram.meFails = true;
    telegram.updates = [
      tgUpdate(605, { caption: "@omcbot zobacz", caption_entities: TG_PHOTO_CAPTION_MENTION, photo: photoSizes("PH605", "F605") }),
    ];
    const state = daemonState();

    await pollTelegramOnce(telegramConfig(), state);

    expect(telegramRefusals()).toEqual([]);
    expect(state.telegramLastUpdateId).toBe(605);
  });

  it("refuses a Discord photo that mentions the bot", async () => {
    const url = `${DISCORD_CDN}/A611/shot.png`;
    const message = discordMessage("1000000000000000611", null, "zobacz", [{ id: "A611", filename: "shot.png", size: 9, url, content_type: "image/png" }]) as Record<string, unknown>;
    discord.messages = [{ ...message, mentions: [{ id: "BOT1" }] }];

    await reply.pollDiscord(discordConfig(), daemonState(), new reply.RateLimiter(60));

    expect(discordRefusals()).toEqual([UNROUTED_REFUSAL]);
    expect(discord.fileRequests).toEqual([]);
  });

  it("refuses nothing for a Discord photo that does not mention the bot", async () => {
    const url = `${DISCORD_CDN}/A612/shot.png`;
    discord.messages = [
      discordMessage("1000000000000000612", null, "zobacz", [{ id: "A612", filename: "shot.png", size: 9, url, content_type: "image/png" }]),
    ];

    await reply.pollDiscord(discordConfig(), daemonState(), new reply.RateLimiter(60));

    expect(discordRefusals()).toEqual([]);
    expect(discord.fileRequests).toEqual([]);
  });

  it("refuses a file in a Slack direct message channel once", async () => {
    const event = {
      type: "message",
      subtype: "file_share",
      channel: "D1",
      user: SLACK_USER,
      ts: "1700000007.000700",
      text: "",
      files: [{ id: "F7", name: "notes.pdf", mimetype: "application/pdf", size: 10, url_private_download: "https://files.slack.com/files-pri/T1-F7/notes.pdf" }],
    };

    await withSlackLoop("D1", [event], async () => {
      await vi.waitFor(() => expect(slackRefusals()).toEqual([UNROUTED_REFUSAL]), { timeout: 10_000 });
      expect(mockSendToPane).not.toHaveBeenCalled();
    });
  });

  it("refuses a file in a Slack channel whose text names the bot, and reads the bot user once", async () => {
    const event = {
      type: "message",
      subtype: "file_share",
      channel: "CH1",
      user: SLACK_USER,
      ts: "1700000008.000800",
      text: `<@${SLACK_BOT_USER}> zobacz`,
      files: [{ id: "F8", name: "notes.pdf", mimetype: "application/pdf", size: 10, url_private_download: "https://files.slack.com/files-pri/T1-F8/notes.pdf" }],
    };

    await withSlackLoop("CH1", [event], async () => {
      await vi.waitFor(() => expect(slackRefusals()).toEqual([UNROUTED_REFUSAL]), { timeout: 10_000 });
      expect(slack.authReads).toBe(1);
    });
  });
});
