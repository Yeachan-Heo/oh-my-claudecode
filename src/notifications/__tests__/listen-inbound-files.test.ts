import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EventEmitter } from "node:events";
import type { ReplyListenerDaemonConfig, ReplyListenerState } from "../reply-listener.js";
import type { SessionMapping } from "../session-registry.js";
import type { ChannelStreamConfig } from "../channel-stream.js";
import { recordChannelStreamRow } from "../../../scripts/lib/progress-draft.mjs";

// The recognizer is the transport. Like src/voice/stt.ts it refuses when neither OMC_VOICE_STT_CMD nor OMC_VOICE_STT_URL is set.
const stt = vi.hoisted(() => ({ text: "run tests", calls: [] as string[] }));
vi.mock("../../voice/stt.js", () => ({
  transcribe: vi.fn(async (wavPath: string) => {
    stt.calls.push(wavPath);
    if (!process.env.OMC_VOICE_STT_CMD && !process.env.OMC_VOICE_STT_URL) {
      throw new Error("no speech recognizer: set OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL");
    }
    return { text: stt.text };
  }),
}));

// The converter is the ffmpeg process: copying the input to the output is enough for the recognizer stub.
vi.mock("../telegram-voice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../telegram-voice.js")>()),
  runFfmpeg: vi.fn(async (args: string[]) => {
    const { copyFileSync } = await import("node:fs");
    const input = args[args.indexOf("-i") + 1];
    const output = args[args.length - 1];
    // A real ffmpeg cannot write its output over its input, so the stand-in refuses that as well.
    if (input === output) throw new Error(`ffmpeg: ${output} is both input and output`);
    copyFileSync(input, output);
  }),
}));

// Any HTTPS request the listener makes (reactions, notices) gets a successful empty answer.
vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: vi.fn((_options: unknown, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { write(chunk: unknown): boolean; destroy(): void; end(): void };
      req.write = () => true;
      req.destroy = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter() as EventEmitter & { statusCode?: number; resume(): void };
          res.statusCode = 200;
          res.resume = () => {};
          callback(res);
          res.emit("data", Buffer.from('{"ok":true}'));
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
  providerRunningInPaneAsync: vi.fn(async (_paneId: string, _socket?: string): Promise<boolean | null> => true),
  capturePaneContent: () => "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n",
  sendToPane: (paneId: string, text: string, enter: boolean) => mockSendToPane(paneId, text, enter),
  // Chat routes send through the outcome primitive, which reports through sendToPane: the sends stay counted there.
  sendToPaneOutcome: (paneId: string, text: string, enter: boolean) =>
    mockSendToPane(paneId, text, enter) ? "delivered" : "not_attempted",
}));

// The pane's directory is the project: a route saves its files there. Other tmux calls answer nothing, so no socket lock is taken.
const mockTmuxExec = vi.fn((args: string[], _options?: unknown) => (args.includes("#{pane_current_path}") ? project : ""));
vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: (args: string[], options?: unknown) => mockTmuxExec(args, options),
}));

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

type ReplyModule = typeof import("../reply-listener.js");
type RegistryModule = typeof import("../session-registry.js");
type RouterModule = typeof import("../inbound-router.js");
type RoomsModule = typeof import("../room-events.js");
type ChannelStreamModule = typeof import("../channel-stream.js");

// Fixtures in the shape the config parser accepts: a Discord user id is 17 to 20 digits, a Slack user id is U or W
// followed by 8 to 11 of A-Z0-9. The same constant is used in the config, the messages and the events.
const DISCORD_USER = "100000000000000001";
const SLACK_USER = "U0123456789";
const MB = 1024 * 1024;
const SAVED_KEYS = [
  "OMC_HOME",
  "CLAUDE_CONFIG_DIR",
  "HOME",
  "USERPROFILE",
  "OMC_REPLY_DEBOUNCE_MS",
  "OMC_CHANNEL_MEDIA",
  "OMC_REPLY_ROUTES",
  "OMC_VOICE_STT_CMD",
  "OMC_VOICE_STT_URL",
  "OMC_CHANNELS_OPS",
  "OMC_REPLY_ENABLED",
  "OMC_REPLY_DISCORD_USER_IDS",
  "OMC_REPLY_SLACK_USER_IDS",
  "OMC_ROOM_EVENTS",
] as const;
/** Switches a test sets itself: every test starts with them off. */
const CLEARED_KEYS = SAVED_KEYS.filter((key) => key !== "OMC_HOME" && key !== "CLAUDE_CONFIG_DIR" && key !== "HOME" && key !== "USERPROFILE" && key !== "OMC_REPLY_DEBOUNCE_MS");

let base: string;
let project: string;
let claudeDir: string;
let saved: Record<string, string | undefined>;
let reply: ReplyModule;
let registry: RegistryModule;
let router: RouterModule;
let rooms: RoomsModule;
let channelStream: ChannelStreamModule;

type FakeFile = { body: string | Buffer; type: string };
// A saved file must match a known type by its first bytes, so the served files start with a real signature.
const PNG_FILE = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("PNG-BYTES")]);
const PDF_FILE = Buffer.from("%PDF-1.7 PDF-BYTES");
let fetchHandler: (url: string) => Response;
/** URLs of the files the listener downloaded: the CDN of Discord and the Slack file host. */
let fileRequests: string[] = [];

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

/** One fake HTTP surface: the Discord channel answers with `messages`, the file URLs with their bytes, the rest with ok. */
function serve(messages: unknown[], files: Record<string, FakeFile> = {}): void {
  fetchHandler = (url) => {
    // Chat routes read the bot account first; without its id the routes are skipped.
    if (url === "https://discord.com/api/v10/users/@me") return json({ id: "BOT1" });
    if (url.startsWith("https://discord.com/api/v10/channels/") && !url.includes("/reactions/")) return json(messages);
    const file = files[url];
    if (file) return new Response(file.body, { status: 200, headers: { "content-type": file.type } });
    return json({ ok: true, url: "wss://slack.test/socket" });
  };
}

function writeConfig(notifications: Record<string, unknown>): void {
  writeFileSync(join(claudeDir, ".omc-config.json"), JSON.stringify({ notifications }));
}

function registerReference(platform: SessionMapping["platform"], messageId: string): void {
  registry.registerMessage({
    platform,
    messageId,
    sessionId: `session-${messageId}`,
    tmuxPaneId: "%42",
    tmuxSessionName: "main",
    event: "session-idle",
    createdAt: new Date().toISOString(),
    projectPath: project,
  } satisfies SessionMapping);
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

function discordConfig(routes?: ReplyListenerDaemonConfig["routes"]): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    includePrefix: true,
    maxMessageLength: 500,
    rateLimitPerMinute: 60,
    pollIntervalMs: 10,
    discordBotToken: "discord-token",
    discordChannelId: "C1",
    authorizedDiscordUserIds: [DISCORD_USER],
    authorizedSlackUserIds: [],
    routes,
  };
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

/** The text sent to the session pane, first call. */
function firstSentText(): string {
  expect(mockSendToPane).toHaveBeenCalledTimes(1);
  return String(mockSendToPane.mock.calls[0][1]);
}

const DISCORD_CDN = "https://cdn.discordapp.com/attachments/1";

beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(homedir(), "omc-listen-files-")));
  project = join(base, "project");
  claudeDir = join(base, "claude");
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
  rooms = await import("../room-events.js");
  channelStream = await import("../channel-stream.js");
});

beforeEach(() => {
  for (const key of CLEARED_KEYS) delete process.env[key];
  process.env.OMC_CHANNEL_MEDIA = "1";
  mockSendToPane.mockClear();
  stt.text = "run tests";
  stt.calls.length = 0;
  fileRequests = [];
  FakeWebSocket.instances.length = 0;
  serve([]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("cdn.discordapp.com") || url.includes("files.slack.com")) fileRequests.push(url);
      return fetchHandler(url);
    }),
  );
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

describe("a Discord file from the sender reaches the session", () => {
  it("gives the session the path of the file it saved to the project inbox", async () => {
    registerReference("discord-bot", "ref-1");
    const url = `${DISCORD_CDN}/A1/shot.png`;
    serve(
      [discordMessage("M1", "ref-1", "zobacz", [{ id: "A1", filename: "shot.png", size: 9, url, content_type: "image/png" }])],
      { [url]: { body: PNG_FILE, type: "image/png" } },
    );

    await reply.pollDiscord(discordConfig(), daemonState(), new reply.RateLimiter(60));

    const path = join(project, ".omc", "inbox", "M1", "shot.png");
    expect(firstSentText()).toContain(`[attachment: ${path}]`);
    expect(readFileSync(path)).toEqual(PNG_FILE);
  });

  it("reads mediaMaxMb from the config file: a file over it is not saved and the session is told", async () => {
    writeConfig({
      enabled: true,
      "discord-bot": { enabled: true, botToken: "discord-token", channelId: "C1" },
      reply: { enabled: true, authorizedDiscordUserIds: [DISCORD_USER], mediaMaxMb: 1, pollIntervalMs: 10 },
    });
    const config = await reply.buildDaemonConfig();
    expect(config).toMatchObject({ mediaMaxMb: 1 });
    registerReference("discord-bot", "ref-2");
    const url = `${DISCORD_CDN}/A2/big.zip`;
    serve(
      [discordMessage("M2", "ref-2", "", [{ id: "A2", filename: "big.zip", size: 2 * MB, url, content_type: "application/zip" }])],
      { [url]: { body: "ZIP-BYTES", type: "application/zip" } },
    );

    await reply.pollDiscord(config!, daemonState(), new reply.RateLimiter(60));

    expect(firstSentText()).toContain("[attachment: skipped: too large (limit 1048576)]");
    expect(fileRequests).toEqual([]);
    expect(existsSync(join(project, ".omc", "inbox", "M2"))).toBe(false);
  });

  it("gives the session the transcript of a .wav file when transcription is on", async () => {
    process.env.OMC_VOICE_STT_CMD = "fake-stt {audio_path}";
    registerReference("discord-bot", "ref-3");
    const url = `${DISCORD_CDN}/A3/voice.wav`;
    serve(
      [discordMessage("M3", "ref-3", "", [{ id: "A3", filename: "voice.wav", size: 9, url, content_type: "audio/wav" }])],
      { [url]: { body: "WAV-BYTES", type: "audio/wav" } },
    );

    await reply.pollDiscord(discordConfig(), daemonState(), new reply.RateLimiter(60));

    const text = firstSentText();
    expect(text).toContain("[voice] run tests");
    expect(text).not.toContain("[attachment: ");
    expect(stt.calls).toHaveLength(1);
  });

  it("gives the session [voice: unavailable] for a .wav file when transcription is off and saves no file", async () => {
    registerReference("discord-bot", "ref-4");
    const url = `${DISCORD_CDN}/A4/voice.wav`;
    serve(
      [discordMessage("M4", "ref-4", "", [{ id: "A4", filename: "voice.wav", size: 9, url, content_type: "audio/wav" }])],
      { [url]: { body: "WAV-BYTES", type: "audio/wav" } },
    );

    await reply.pollDiscord(discordConfig(), daemonState(), new reply.RateLimiter(60));

    // The audio is downloaded and handed to the recognizer, which refuses without OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL.
    expect(stt.calls).toHaveLength(1);
    expect(firstSentText()).toContain("[voice: unavailable]");
    expect(existsSync(join(project, ".omc", "inbox", "M4", "voice.wav"))).toBe(false);
  });

  it("saves a file of a chat route to the pane's project inbox and names its path", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    const routes = router.parseReplyRoutes([
      { platform: "discord-bot", chat: "C1", target: { pane: "%7" }, allowFrom: [DISCORD_USER], activation: "always" },
    ]);
    const config = discordConfig(routes);
    const state = daemonState();
    const url = `${DISCORD_CDN}/A5/shot.png`;
    serve(
      [discordMessage("M5", null, "zobacz", [{ id: "A5", filename: "shot.png", size: 9, url, content_type: "image/png" }])],
      { [url]: { body: PNG_FILE, type: "image/png" } },
    );

    await reply.pollDiscord(config, state, new reply.RateLimiter(60));
    await reply.deliverRoutedMessages(config, state, new reply.RateLimiter(60));

    const path = join(project, ".omc", "inbox", "M5", "shot.png");
    expect(firstSentText()).toContain(`[attachment: ${path}]`);
    expect(firstSentText()).not.toContain("[attachment: omitted]");
    expect(mockSendToPane.mock.calls[0][0]).toBe("%7");
    expect(readFileSync(path)).toEqual(PNG_FILE);
    expect(fileRequests).toEqual([url]);
  });

  it("keeps a file in a room as [attachment: omitted] and never injects it", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    const routes = router.parseReplyRoutes([
      { platform: "discord-bot", chat: "C1", target: { pane: "%8" }, allowFrom: [DISCORD_USER], activation: "always" },
    ]);
    const config = discordConfig(rooms.markRoomRoutes(routes, ["discord-bot:C1"]));
    const url = `${DISCORD_CDN}/A6/shot.png`;
    serve(
      [discordMessage("M6", null, "zobacz", [{ id: "A6", filename: "shot.png", size: 9, url, content_type: "image/png" }])],
      { [url]: { body: "PNG-BYTES", type: "image/png" } },
    );

    const state = daemonState();
    await reply.pollDiscord(config, state, new reply.RateLimiter(60));
    // A room message that the route queue still holds is injected here; the sendToPane assertion below then fails.
    await reply.deliverRoutedMessages(config, state, new reply.RateLimiter(60));

    const { events } = rooms.readRoomEvents(rooms.roomsDir(), "discord-bot:C1", 0);
    expect(events.map((event) => event.text)).toContain("zobacz [attachment: omitted]");
    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(fileRequests).toEqual([]);
  });
});

describe("a Slack file from the sender reaches the session through Socket Mode", () => {
  it("passes a file_share event of the channel to the handler and gives the session the saved path", async () => {
    writeConfig({
      enabled: true,
      "slack-bot": { enabled: true, appToken: "xapp-test", botToken: "xoxb-test", channelId: "CH1" },
      reply: { enabled: true, authorizedSlackUserIds: [SLACK_USER], pollIntervalMs: 10 },
    });
    registerReference("slack-bot", "1700000000.000100");
    const url = "https://files.slack.com/files-pri/T1-F1/notes.pdf";
    serve([], { [url]: { body: PDF_FILE, type: "application/pdf" } });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const onSpy = vi.spyOn(process, "on");
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const loop = reply.pollLoop();
    try {
      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1), { timeout: 10_000 });
      const socket = FakeWebSocket.instances[0];
      socket.emit("open");
      socket.emit("message", { data: JSON.stringify({ type: "hello" }) });
      socket.emit("message", {
        data: JSON.stringify({
          type: "events_api",
          envelope_id: "E1",
          payload: {
            event: {
              type: "message",
              subtype: "file_share",
              channel: "CH1",
              user: SLACK_USER,
              ts: "1700000001.000200",
              thread_ts: "1700000000.000100",
              text: "",
              files: [{ id: "F1", name: "notes.pdf", mimetype: "application/pdf", size: PDF_FILE.length, url_private_download: url }],
            },
          },
        }),
      });

      await vi.waitFor(() => expect(mockSendToPane).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      const path = join(project, ".omc", "inbox", "1700000001.000200", "notes.pdf");
      expect(String(mockSendToPane.mock.calls[0][1])).toContain(`[attachment: ${path}]`);
      expect(readFileSync(path)).toEqual(PDF_FILE);
    } finally {
      // The loop ends only through its shutdown handler: call it, with exit stubbed, so no listener outlives the test.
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
  });
});

describe("a reply to a progress draft the channel stream sent reaches the project of its turn", () => {
  it("gives the session the path of a file replied to the draft", async () => {
    const draftId = "700000000000000001";
    const messageId = "800000000000000001";
    const savedPane = process.env.TMUX_PANE;
    process.env.TMUX_PANE = "%9";
    process.env.OMC_CHANNEL_STREAM = "progress";
    try {
      const stream = channelStream.createDaemonChannelStream({ discordBotToken: "discord-token", discordChannelId: "C1" } as ChannelStreamConfig);
      if (!stream) throw new Error("the channel stream has no destination");
      // The chat answers the draft's send with its id. The draft goes out after the first tool row, as in the stream's own tests.
      fetchHandler = () => json({ id: draftId });
      recordChannelStreamRow("UserPromptSubmit", { session_id: "s-draft", cwd: project }, project);
      await stream.tick(0);
      for (const at of [500, 1000, 2000]) {
        recordChannelStreamRow("PostToolUse", { session_id: "s-draft", cwd: project, tool_name: "Bash", tool_input: { command: "ls" } }, project);
        await stream.tick(at);
      }
    } finally {
      delete process.env.OMC_CHANNEL_STREAM;
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
    }

    const url = `${DISCORD_CDN}/A8/shot.png`;
    serve(
      [discordMessage(messageId, draftId, "zobacz", [{ id: "A8", filename: "shot.png", size: 9, url, content_type: "image/png" }])],
      { [url]: { body: PNG_FILE, type: "image/png" } },
    );

    await reply.pollDiscord(discordConfig(), daemonState(), new reply.RateLimiter(60));

    const path = join(project, ".omc", "inbox", messageId, "shot.png");
    expect(firstSentText()).toContain(`[attachment: ${path}]`);
    expect(readFileSync(path)).toEqual(PNG_FILE);
  });
});

describe("a sender's text cannot pass maxMessageLength through the separator when the mapping has no project path", () => {
  // These tests check the cut, so OMC_REPLY_TEXT_FILE is 0 here. Only the value 1 saves a long reply to a file instead.
  let savedTextFile: string | undefined;
  beforeEach(() => {
    savedTextFile = process.env.OMC_REPLY_TEXT_FILE;
    process.env.OMC_REPLY_TEXT_FILE = "0";
  });
  afterEach(() => {
    if (savedTextFile === undefined) delete process.env.OMC_REPLY_TEXT_FILE;
    else process.env.OMC_REPLY_TEXT_FILE = savedTextFile;
  });

  it("cuts a Discord message with a file at maxMessageLength", async () => {
    registry.registerMessage({
      platform: "discord-bot",
      messageId: "ref-9",
      sessionId: "session-ref-9",
      tmuxPaneId: "%42",
      tmuxSessionName: "main",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    } satisfies SessionMapping);
    const url = `${DISCORD_CDN}/A9/shot.png`;
    serve(
      [discordMessage("M9", "ref-9", `${"x".repeat(30)}\uE000tail`, [{ id: "A9", filename: "shot.png", size: 9, url, content_type: "image/png" }])],
      { [url]: { body: "PNG-BYTES", type: "image/png" } },
    );

    await reply.pollDiscord({ ...discordConfig(), includePrefix: false, maxMessageLength: 20 }, daemonState(), new reply.RateLimiter(60));

    expect(firstSentText()).toBe("x".repeat(20));
  });

  it("cuts a Slack file message at maxMessageLength", async () => {
    writeConfig({
      enabled: true,
      "slack-bot": { enabled: true, appToken: "xapp-test", botToken: "xoxb-test", channelId: "CH1" },
      reply: { enabled: true, authorizedSlackUserIds: [SLACK_USER], pollIntervalMs: 10, maxMessageLength: 20, includePrefix: false },
    });
    registry.registerMessage({
      platform: "slack-bot",
      messageId: "1700000000.000100",
      sessionId: "session-slack-ref",
      tmuxPaneId: "%42",
      tmuxSessionName: "main",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    } satisfies SessionMapping);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const onSpy = vi.spyOn(process, "on");
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const loop = reply.pollLoop();
    try {
      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1), { timeout: 10_000 });
      const socket = FakeWebSocket.instances[0];
      socket.emit("open");
      socket.emit("message", { data: JSON.stringify({ type: "hello" }) });
      socket.emit("message", {
        data: JSON.stringify({
          type: "events_api",
          envelope_id: "E5",
          payload: {
            event: {
              type: "message",
              subtype: "file_share",
              channel: "CH1",
              user: SLACK_USER,
              ts: "1700000005.000600",
              thread_ts: "1700000000.000100",
              text: `${"x".repeat(30)}\uE000tail`,
              files: [{ id: "F5", name: "notes.txt", mimetype: "text/plain", size: 7, url_private_download: "https://files.slack.com/files-pri/T1-F5/notes.txt" }],
            },
          },
        }),
      });

      await vi.waitFor(() => expect(mockSendToPane).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      const text = String(mockSendToPane.mock.calls[0][1]);
      expect(text).not.toContain("tail");
      expect(text.endsWith("x")).toBe(true);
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
  });
});

describe("with OMC_CHANNEL_MEDIA off, a file is neither downloaded nor injected", () => {
  it("gives a Discord message with a file its text only, and downloads nothing", async () => {
    delete process.env.OMC_CHANNEL_MEDIA;
    registerReference("discord-bot", "ref-7");
    const url = `${DISCORD_CDN}/A7/shot.png`;
    serve(
      [discordMessage("M7", "ref-7", "zobacz", [{ id: "A7", filename: "shot.png", size: 9, url, content_type: "image/png" }])],
      { [url]: { body: "PNG-BYTES", type: "image/png" } },
    );

    await reply.pollDiscord(discordConfig(), daemonState(), new reply.RateLimiter(60));

    expect(firstSentText()).toContain("zobacz");
    expect(firstSentText()).not.toContain("[attachment: ");
    expect(fileRequests).toEqual([]);
    expect(existsSync(join(project, ".omc", "inbox", "M7"))).toBe(false);
  });

  it("injects nothing for a Slack file_share event and takes the next plain message", async () => {
    delete process.env.OMC_CHANNEL_MEDIA;
    writeConfig({
      enabled: true,
      "slack-bot": { enabled: true, appToken: "xapp-test", botToken: "xoxb-test", channelId: "CH1" },
      reply: { enabled: true, authorizedSlackUserIds: [SLACK_USER], pollIntervalMs: 10 },
    });
    registerReference("slack-bot", "1700000000.000100");
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const onSpy = vi.spyOn(process, "on");
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const loop = reply.pollLoop();
    try {
      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1), { timeout: 10_000 });
      const socket = FakeWebSocket.instances[0];
      socket.emit("open");
      socket.emit("message", { data: JSON.stringify({ type: "hello" }) });
      // The file_share event is dropped without the switch. The plain message after it is the sync point: frames are handled in order.
      socket.emit("message", {
        data: JSON.stringify({
          type: "events_api",
          envelope_id: "E3",
          payload: {
            event: {
              type: "message",
              subtype: "file_share",
              channel: "CH1",
              user: SLACK_USER,
              ts: "1700000003.000400",
              thread_ts: "1700000000.000100",
              text: "",
              files: [{ id: "F3", name: "notes.txt", mimetype: "text/plain", size: 7, url_private_download: "https://files.slack.com/files-pri/T1-F3/notes.txt" }],
            },
          },
        }),
      });
      socket.emit("message", {
        data: JSON.stringify({
          type: "events_api",
          envelope_id: "E4",
          payload: {
            event: { type: "message", channel: "CH1", user: SLACK_USER, ts: "1700000004.000500", thread_ts: "1700000000.000100", text: "just text" },
          },
        }),
      });

      await vi.waitFor(() => expect(mockSendToPane).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(String(mockSendToPane.mock.calls[0][1])).toContain("just text");
      expect(String(mockSendToPane.mock.calls[0][1])).not.toContain("[attachment: ");
      expect(fileRequests).toEqual([]);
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
  });
});
