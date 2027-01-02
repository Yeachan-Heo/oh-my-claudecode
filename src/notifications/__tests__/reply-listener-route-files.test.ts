import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EventEmitter } from "node:events";
import type { ReplyListenerDaemonConfig, ReplyListenerState } from "../reply-listener.js";
import type { SessionMapping } from "../session-registry.js";
import type { ChatTaskKey } from "../chat-tasks.js";
import type { InboundMessage } from "../inbound-router.js";

// The tmux panes that are listed, and the directory each pane reports.
const tmuxState = vi.hoisted(() => ({
  panes: [] as Array<{ id: string; server: string }>,
  dirs: {} as Record<string, string>,
}));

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
  providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
  listTmuxPanesStrict: () => tmuxState.panes,
  capturePaneContent: () => "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n",
  sendToPane: (paneId: string, text: string, enter: boolean) => mockSendToPane(paneId, text, enter),
  sendToPaneOutcome: (paneId: string, text: string, enter: boolean) =>
    mockSendToPane(paneId, text, enter) ? "delivered" : "not_attempted",
}));

// The pane's directory is the project: a route saves its files there. Other tmux calls answer nothing, so no socket lock is taken.
const mockTmuxExec = vi.fn((args: string[], _options?: unknown) =>
  args.includes("#{pane_current_path}") ? (tmuxState.dirs[args[args.indexOf("-t") + 1]] ?? project) : "",
);
vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: (args: string[], options?: unknown) => mockTmuxExec(args, options),
}));

type ReplyModule = typeof import("../reply-listener.js");
type RegistryModule = typeof import("../session-registry.js");
type RouterModule = typeof import("../inbound-router.js");
type ChatTasksModule = typeof import("../chat-tasks.js");
type QueueModule = typeof import("../ingress-queue.js");
type ChannelStateModule = typeof import("../channel-state.js");
type DurableInboundModule = typeof import("../platforms/durable-inbound.js");

let base: string;
let reply: ReplyModule;
let registry: RegistryModule;
let router: RouterModule;
let chatTasks: ChatTasksModule;
let queueModule: QueueModule;
let channelState: ChannelStateModule;
let durable: DurableInboundModule;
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
  "OMC_CHAT_SESSIONS",
  "OMC_TELEGRAM_ALLOWED_USERS",
  "OMC_REPLY_STOP",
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
const slack = { posts: [] as Array<{ channel: string; text: string }>, authReads: 0, fileDelayMs: 0 };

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
      if (url.startsWith("https://files.slack.com/")) {
        // A download that takes slack.fileDelayMs, so a message sent after it can arrive first.
        await new Promise((resolve) => setTimeout(resolve, slack.fileDelayMs));
        return new Response(PNG_FILE, { status: 200 });
      }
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
async function withSlackLoop(
  channelId: string,
  events: unknown[],
  check: () => Promise<void>,
  routes: Array<Record<string, unknown>> = [],
): Promise<void> {
  writeFileSync(
    join(base, "claude", ".omc-config.json"),
    JSON.stringify({
      notifications: {
        enabled: true,
        "slack-bot": { enabled: true, appToken: "xapp-test", botToken: "xoxb-test", channelId },
        reply: { enabled: true, authorizedSlackUserIds: [SLACK_USER], pollIntervalMs: 10, routes },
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
  chatTasks = await import("../chat-tasks.js");
  queueModule = await import("../ingress-queue.js");
  channelState = await import("../channel-state.js");
  durable = await import("../platforms/durable-inbound.js");
});

beforeEach(() => {
  delete process.env.OMC_REPLY_ROUTES;
  delete process.env.OMC_REPLY_STOP;
  delete process.env.OMC_CHANNELS_OPS;
  delete process.env.OMC_CHAT_SESSIONS;
  delete process.env.OMC_TELEGRAM_ALLOWED_USERS;
  process.env.OMC_CHANNEL_MEDIA = "1";
  mockSendToPane.mockClear();
  tmuxState.panes = [];
  tmuxState.dirs = {};
  slack.fileDelayMs = 0;
  reply.resetRoutingForTests();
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
  vi.useRealTimers();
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

describe("a Slack route keeps the order of its messages", () => {
  it("routes a file before a text that came after it, though the file is still downloading", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    slack.fileDelayMs = 300;
    const route = { platform: "slack-bot", chat: "CH2", allowFrom: [SLACK_USER], target: { pane: "%7" }, activation: "always" };
    const file = { id: "F9", name: "shot.png", mimetype: "image/png", size: 9, url_private_download: "https://files.slack.com/files-pri/T1-F9/shot.png" };
    const events = [
      { type: "message", subtype: "file_share", channel: "CH2", user: SLACK_USER, ts: "1700000009.000900", text: "look at this", files: [file] },
      { type: "message", channel: "CH2", user: SLACK_USER, ts: "1700000009.000901", text: "then this" },
    ];

    await withSlackLoop(
      "CH2",
      events,
      async () => {
        await vi.waitFor(() => expect(sentTexts().join("\n")).toContain("then this"), { timeout: 10_000 });
        const sent = sentTexts().join("\n");
        expect(sent).toContain("look at this");
        expect(sent.indexOf("look at this")).toBeLessThan(sent.indexOf("then this"));
      },
      [route],
    );
  });
});

describe("a Slack file on a chat route is saved to the project inbox", () => {
  it("saves a file and names its path in the text sent to the pane", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    const route = { platform: "slack-bot", chat: "CH3", allowFrom: [SLACK_USER], target: { pane: "%7" }, activation: "always" };
    const file = { id: "F10", name: "shot.png", mimetype: "image/png", size: PNG_FILE.length, url_private_download: "https://files.slack.com/files-pri/T1-F10/shot.png" };
    const event = { type: "message", subtype: "file_share", channel: "CH3", user: SLACK_USER, ts: "1700000010.001000", text: "zobacz", files: [file] };

    await withSlackLoop(
      "CH3",
      [event],
      async () => {
        await vi.waitFor(() => expect(sentTexts()).toHaveLength(1), { timeout: 10_000 });
        const path = join(project, ".omc", "inbox", "1700000010.001000", "shot.png");
        expect(sentTexts()[0]).toContain(`[attachment: ${path}]`);
        expect(readFileSync(path)).toEqual(PNG_FILE);
        expect(mockSendToPane.mock.calls[0][0]).toBe("%7");
      },
      [route],
    );
  });
});

// A queued or an in-memory routed message that fails is retried by its own limits. The clock is faked (Date only) so a
// retry's delay passes at once, and the chat tasks live in the sandbox store.
describe("a routed message that failed keeps the recipient of its first attempt", () => {
  const CHAT_KEY: ChatTaskKey = { channel: "telegram", chatId: "-100", senderId: TG_USER };
  const OTHER_USER = "43";
  const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
  const NOT_DELIVERED = "Your reply was not delivered to the agent. Send it again when the agent is idle.";
  const NO_LONGER_ACTIVE = "Task a is no longer active. Nothing was sent. Start it again with /session new a.";
  const STOPPED = "Your text was not delivered to the agent: it came before /stop, so it was dropped.";
  const PANE_ROUTE = { target: { pane: "%7" }, activation: "always" };

  function config(): ReplyListenerDaemonConfig {
    return telegramConfig(telegramRoutes([PANE_ROUTE]));
  }

  function newLimiter() {
    return new reply.RateLimiter(60);
  }

  function telegramMessage(messageId: number, text: string, senderId = TG_USER): InboundMessage {
    return { platform: "telegram", chat: "-100", senderId, sender: "Ana", messageId: String(messageId), text };
  }

  /** Puts a message into the durable queue, as a webhook or an adapter does. */
  function enqueueMessage(message: InboundMessage): void {
    const queue = queueModule.openIngressQueue(channelState.ingressQueuePath());
    queue.enqueue("telegram", { kind: durable.ADAPTER_INBOUND_KIND, message }, Date.now());
    queue.close();
  }

  /** Ends the rows that are still pending, so a row of an earlier test does not run in this one. */
  function clearQueue(): void {
    const queue = queueModule.openIngressQueue(channelState.ingressQueuePath());
    for (const row of queue.due(Number.MAX_SAFE_INTEGER, 1000)) queue.markDone(row.id);
    queue.close();
  }

  function queueCounts(): Record<string, number> {
    const queue = queueModule.openIngressQueue(channelState.ingressQueuePath());
    try {
      return { ...queue.countByState() };
    } finally {
      queue.close();
    }
  }

  /** The queue rows still pending, by the id of their message, with the recipient each one was first attempted for. */
  function queuedRecipients(): Record<string, unknown> {
    const queue = queueModule.openIngressQueue(channelState.ingressQueuePath());
    try {
      return Object.fromEntries(
        queue
          .due(Number.MAX_SAFE_INTEGER, 1000)
          .map((row): [string, unknown] => [(row.payload as { message: InboundMessage }).message.messageId, row.recipient]),
      );
    } finally {
      queue.close();
    }
  }

  /** Sets the tasks of the sender: "a" on pane %9 and "b" on pane %10, with `selected` selected. */
  function setTasks(selected: string): void {
    chatTasks.updateChatTasks(CHAT_KEY, (record) => {
      record.tasks = [];
      record.selected = undefined;
      chatTasks.addChatTask(record, { name: "a", paneId: "%9", server: "1:1", state: "active" });
      chatTasks.addChatTask(record, { name: "b", paneId: "%10", server: "1:1", state: "active" });
      chatTasks.selectChatTask(record, selected);
    });
  }

  function closeTask(name: string): void {
    chatTasks.updateChatTasks(CHAT_KEY, (record) => {
      chatTasks.closeChatTask(record, name);
    });
  }

  function selectTask(name: string): void {
    chatTasks.updateChatTasks(CHAT_KEY, (record) => {
      chatTasks.selectChatTask(record, name);
    });
  }

  /** The texts the listener sent to the Telegram chat. */
  function telegramTexts(): string[] {
    return telegram.calls
      .filter((call) => call.path.includes("/sendMessage"))
      .map((call) => (JSON.parse(call.body) as { text: string }).text);
  }

  beforeEach(() => {
    process.env.OMC_REPLY_ROUTES = "1";
    process.env.OMC_CHAT_SESSIONS = "1";
    process.env.OMC_TELEGRAM_ALLOWED_USERS = TG_USER;
    tmuxState.panes = [
      { id: "%9", server: "1:1" },
      { id: "%10", server: "1:1" },
    ];
    clearQueue();
    setTasks("a");
  });

  it("retries a queued message at the task it was first typed into, after the sender selected another task", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    enqueueMessage(telegramMessage(501, "first"));

    await reply.drainIngressQueue(config(), daemonState(), newLimiter());
    mockSendToPane.mockReturnValueOnce(false);
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());
    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    expect(mockSendToPane.mock.calls[0][0]).toBe("%9");

    reply.routeInbound(telegramMessage(502, "/session use b"), config(), null);
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());
    expect(chatTasks.findChatTaskRecord(chatTasks.readChatTasks(), CHAT_KEY)?.selected).toBe("b");

    vi.setSystemTime(T0 + 1_000);
    await reply.drainIngressQueue(config(), daemonState(), newLimiter());
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());
    expect(mockSendToPane).toHaveBeenLastCalledWith("%9", expect.stringContaining("first"), true);
    expect(queueCounts().pending).toBe(0);
  });

  it("refuses a queued message whose task has ended since its first attempt, and types it into no pane", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    enqueueMessage(telegramMessage(511, "ended"));

    await reply.drainIngressQueue(config(), daemonState(), newLimiter());
    mockSendToPane.mockReturnValueOnce(false);
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());
    const typedSoFar = mockSendToPane.mock.calls.length;

    closeTask("a");
    vi.setSystemTime(T0 + 1_000);
    await reply.drainIngressQueue(config(), daemonState(), newLimiter());
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());

    expect(mockSendToPane).toHaveBeenCalledTimes(typedSoFar);
    expect(telegramTexts()).toContain(NO_LONGER_ACTIVE);
    expect(queueCounts().pending).toBe(0);
  });

  it("tells the sender once that its queued message was not delivered after the last attempt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    enqueueMessage(telegramMessage(521, "never"));

    for (let attempt = 1; attempt <= 5; attempt++) {
      await reply.drainIngressQueue(config(), daemonState(), newLimiter());
      mockSendToPane.mockReturnValueOnce(false);
      await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());
      vi.setSystemTime(Date.now() + 60_000);
    }

    expect(mockSendToPane).toHaveBeenCalledTimes(5);
    expect(queueCounts().dead).toBe(1);
    expect(telegramTexts().filter((text) => text === NOT_DELIVERED)).toHaveLength(1);
  });

  it("retries a message without a queue row at the task it was first typed into", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    reply.routeInbound(telegramMessage(531, "plain"), config(), null);

    mockSendToPane.mockReturnValueOnce(false);
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());
    expect(mockSendToPane.mock.calls[0][0]).toBe("%9");

    selectTask("b");
    vi.setSystemTime(T0 + 60_000);
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());
    expect(mockSendToPane).toHaveBeenLastCalledWith("%9", expect.stringContaining("plain"), true);
  });

  it("does not type the text sent before /stop, and tells its sender that it was dropped", async () => {
    process.env.OMC_REPLY_STOP = "1";
    delete process.env.OMC_CHAT_SESSIONS;
    reply.routeInbound(telegramMessage(541, "before stop"), config(), null);
    reply.routeInbound(telegramMessage(542, "/stop"), config(), null);

    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());

    expect(sentTexts().join("\n")).not.toContain("before stop");
    expect(telegramTexts()).toContain(STOPPED);
  });

  it("types the text sent before /stop when OMC_REPLY_STOP is off, because that /stop does not interrupt", async () => {
    delete process.env.OMC_CHAT_SESSIONS;
    reply.routeInbound(telegramMessage(543, "before stop"), config(), null);
    reply.routeInbound(telegramMessage(544, "/stop"), config(), null);

    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());

    expect(sentTexts().join("\n")).toContain("before stop");
    expect(telegramTexts()).not.toContain(STOPPED);
  });

  it("keeps the recipient on the sender's own queued message, not on the context of another sender", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const mentionConfig = telegramConfig(
      telegramRoutes([{ target: { pane: "%7" }, activation: "mention", allowFrom: [TG_USER, OTHER_USER] }]),
    );
    process.env.OMC_TELEGRAM_ALLOWED_USERS = `${TG_USER},${OTHER_USER}`;
    enqueueMessage(telegramMessage(551, "context", OTHER_USER));
    enqueueMessage({ ...telegramMessage(552, "@omc_bot status"), mentionsBot: true });

    await reply.drainIngressQueue(mentionConfig, daemonState(), newLimiter());
    mockSendToPane.mockReturnValueOnce(false);
    await reply.deliverRoutedMessages(mentionConfig, daemonState(), newLimiter());

    const recipients = queuedRecipients();
    expect(Object.keys(recipients).sort()).toEqual(["551", "552"]);
    expect(recipients["552"]).toMatchObject({ kind: "task", name: "a", paneId: "%9" });
    expect(recipients["551"]).toBeUndefined();
  });

  it("drops nothing when a queued /stop comes back after the rate limit deferred it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    process.env.OMC_REPLY_STOP = "1";
    mockTmuxExec.mockClear();
    enqueueMessage(telegramMessage(561, "/stop"));
    await reply.drainIngressQueue(config(), daemonState(), newLimiter());

    // The rate limit is spent: the /stop is deferred, and its recipient stays on its row.
    const spent = new reply.RateLimiter(1);
    expect(spent.canProceed()).toBe(true);
    await reply.deliverRoutedMessages(config(), daemonState(), spent);
    expect(mockTmuxExec.mock.calls.some(([args]) => args.includes("Escape"))).toBe(false);

    // A text sent after the /stop waits in the debounce when the deferred /stop comes back.
    vi.setSystemTime(T0 + 1_000);
    reply.routeInbound(telegramMessage(562, "after stop"), config(), null);
    vi.setSystemTime(T0 + 61_000);
    await reply.drainIngressQueue(config(), daemonState(), newLimiter());
    await reply.deliverRoutedMessages(config(), daemonState(), newLimiter());

    expect(telegramTexts()).not.toContain(STOPPED);
    expect(mockTmuxExec.mock.calls.some(([args]) => args.join(" ") === "send-keys -t %9 Escape")).toBe(true);
    expect(sentTexts()).toEqual([expect.stringContaining("after stop")]);
    expect(queueCounts().pending).toBe(0);
  });
});

/** A /stop on a mention route: the bot is addressed by a reply to its message, and the texts of two senders wait. */
describe("a /stop on a mention route interrupts its conversation", () => {
  const OTHER = "43";
  const STOPPED = "Your text was not delivered to the agent: it came before /stop, so it was dropped.";
  const MENTION_ROUTE = { target: { pane: "%7" }, activation: "mention", allowFrom: [TG_USER, OTHER], mentionPatterns: ["@omc_bot"] };

  function config(): ReplyListenerDaemonConfig {
    return telegramConfig(telegramRoutes([MENTION_ROUTE]));
  }

  function message(messageId: number, text: string, senderId = TG_USER, sender = "Ana"): InboundMessage {
    return { platform: "telegram", chat: "-100", senderId, sender, messageId: String(messageId), text };
  }

  /** The texts the listener sent to the Telegram chat, each with the message it replies to. */
  function telegramReplies(): Array<{ text: string; to: number }> {
    return telegram.calls
      .filter((call) => call.path.includes("/sendMessage"))
      .map((call) => {
        const body = JSON.parse(call.body) as { text: string; reply_to_message_id: number };
        return { text: body.text, to: body.reply_to_message_id };
      });
  }

  /** Whether Escape was sent to the pane: the interrupt of a /stop. */
  function interruptsSent(paneId: string): boolean {
    return mockTmuxExec.mock.calls.some(([args]) => args.join(" ") === `send-keys -t ${paneId} Escape`);
  }

  beforeEach(() => {
    process.env.OMC_REPLY_ROUTES = "1";
    process.env.OMC_REPLY_STOP = "1";
    mockTmuxExec.mockClear();
  });

  it("interrupts the session on a /stop that is a reply to the bot, and keeps the context of the conversation", async () => {
    reply.routeInbound(message(601, "earlier"), config(), null);
    await reply.deliverRoutedMessages(config(), daemonState(), new reply.RateLimiter(60));

    reply.routeInbound({ ...message(602, "/stop"), replyToBot: true }, config(), null);
    await reply.deliverRoutedMessages(config(), daemonState(), new reply.RateLimiter(60));
    expect(interruptsSent("%7")).toBe(true);
    expect(sentTexts()).toEqual([]);

    reply.routeInbound({ ...message(603, "@omc_bot status"), mentionsBot: true }, config(), null);
    await reply.deliverRoutedMessages(config(), daemonState(), new reply.RateLimiter(60));
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain("earlier");
  });

  it("on a /stop drops only the sender's own text of a put-back injection, and gives the other sender's context back", async () => {
    reply.routeInbound(message(611, "context", OTHER, "Bob"), config(), null);
    await reply.deliverRoutedMessages(config(), daemonState(), new reply.RateLimiter(60));

    reply.routeInbound({ ...message(612, "@omc_bot status"), mentionsBot: true }, config(), null);
    mockSendToPane.mockReturnValueOnce(false);
    await reply.deliverRoutedMessages(config(), daemonState(), new reply.RateLimiter(60));
    expect(sentTexts()[0]).toContain("context");

    reply.routeInbound({ ...message(613, "/stop"), replyToBot: true }, config(), null);
    await reply.deliverRoutedMessages(config(), daemonState(), new reply.RateLimiter(60));
    expect(telegramReplies()).toEqual([{ text: STOPPED, to: 612 }]);
    expect(interruptsSent("%7")).toBe(true);

    reply.routeInbound({ ...message(614, "@omc_bot again"), mentionsBot: true }, config(), null);
    await reply.deliverRoutedMessages(config(), daemonState(), new reply.RateLimiter(60));
    expect(sentTexts().at(-1)).toContain("Bob: context");
  });
});


describe("the files of a message go to the project of its selected task", () => {
  it("saves a photo in the project of the selected task rather than in that of the route's session", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    process.env.OMC_CHAT_SESSIONS = "1";
    const taskProject = join(base, "task-project");
    mkdirSync(taskProject, { recursive: true });
    tmuxState.dirs["%9"] = taskProject;
    tmuxState.panes = [{ id: "%9", server: "1:1" }];
    chatTasks.updateChatTasks({ channel: "telegram", chatId: "-100", senderId: TG_USER }, (record) => {
      record.tasks = [];
      record.selected = undefined;
      chatTasks.addChatTask(record, { name: "a", paneId: "%9", server: "1:1", state: "active" });
      chatTasks.selectChatTask(record, "a");
    });
    registry.registerMessage({
      platform: "telegram",
      messageId: "9502",
      sessionId: "route-session",
      tmuxPaneId: "%42",
      tmuxSessionName: "main",
      event: "session-idle",
      createdAt: new Date().toISOString(),
      projectPath: project,
    } satisfies SessionMapping);
    telegram.files["files/F502"] = PNG_FILE;
    telegram.updates = [tgUpdate(502, { caption: "zobacz", photo: photoSizes("PH502", "F502") })];

    await pollTelegramOnce(telegramConfig(telegramRoutes([{ target: { session: "route-session" }, activation: "always" }])), daemonState());

    expect(existsSync(join(taskProject, ".omc", "inbox", "502", "PH502.jpg"))).toBe(true);
    expect(existsSync(join(project, ".omc", "inbox", "502", "PH502.jpg"))).toBe(false);
  });
});
