import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplyListenerDaemonConfig, ReplyListenerState } from "../reply-listener.js";
import type { SessionMapping } from "../session-registry.js";

// One fake Telegram endpoint. getUpdates returns the queued batches; getFile and the file download serve the bytes;
// sendMessage succeeds. Every request is recorded.
const telegram = vi.hoisted(() => ({
  batches: [] as unknown[][],
  requests: [] as Array<{ method: string; path: string; timeout?: number }>,
  files: {} as Record<string, { filePath: string; body: Buffer; reportedSize?: number }>,
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  const answer = (callback: (res: unknown) => void, status: number, body: Buffer) => {
    setImmediate(() => {
      const res = new EventEmitter() as import("node:events").EventEmitter & Record<string, unknown>;
      res.statusCode = status;
      res.resume = () => {};
      callback(res);
      res.emit("data", body);
      res.emit("end");
    });
  };
  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  return {
    request: vi.fn((options: { path: string; method?: string; timeout?: number }, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as import("node:events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        end(chunk?: Buffer | string): void;
      };
      const path = options.path;
      const method = options.method ?? "GET";
      req.write = () => true;
      req.destroy = () => {};
      req.end = () => {
        telegram.requests.push({ method, path, timeout: options.timeout });
        if (path.includes("/getUpdates")) {
          answer(callback, 200, json({ ok: true, result: telegram.batches.shift() ?? [] }));
        } else if (path.includes("/getFile?file_id=")) {
          const fileId = decodeURIComponent(path.split("file_id=")[1]);
          const file = telegram.files[fileId];
          if (!file) return answer(callback, 400, json({ ok: false }));
          answer(callback, 200, json({ ok: true, result: { file_id: fileId, file_size: file.reportedSize ?? file.body.length, file_path: file.filePath } }));
        } else if (path.includes("/file/bot")) {
          const filePath = path.slice(path.indexOf("/file/bot")).split("/").slice(3).join("/");
          const file = Object.values(telegram.files).find((entry) => entry.filePath === filePath);
          if (!file) return answer(callback, 404, Buffer.alloc(0));
          answer(callback, 200, file.body);
        } else if (path.includes("/sendMessage")) {
          answer(callback, 200, json({ ok: true, result: { message_id: 901 } }));
        } else {
          answer(callback, 404, json({ ok: false }));
        }
      };
      return req;
    }),
  };
});

const mockSendToPane = vi.fn((_paneId: string, _text: string, _enter: boolean) => true);
vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  capturePaneContent: () => "$ ready",
  sendToPane: (paneId: string, text: string, enter: boolean) => mockSendToPane(paneId, text, enter),
}));

const TOKEN = "123456:ABC_def-GHI";
const CHAT_ID = "-1001";
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const SAVED_KEYS = ["OMC_HOME", "HOME", "USERPROFILE", "OMC_CHANNEL_MEDIA"];

type ReplyModule = typeof import("../reply-listener.js");
type RegistryModule = typeof import("../session-registry.js");

let home: string;
let project: string;
let oldEnv: Record<string, string | undefined>;
let reply: ReplyModule;
let registry: RegistryModule;
let consoleLog: ReturnType<typeof vi.spyOn>;

/** A photo message: Telegram sends one update per photo of an album, all with the same media_group_id. */
function photoUpdate(updateId: number, fileId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: 600 + updateId,
      chat: { id: Number(CHAT_ID) },
      reply_to_message: { message_id: 77 },
      media_group_id: "g1",
      ...(updateId === 1 ? { caption: "co tu jest" } : {}),
      photo: [
        { file_id: `${fileId}-small`, file_unique_id: `${fileId}-s`, file_size: 10, width: 10, height: 10 },
        { file_id: fileId, file_unique_id: `${fileId}-u`, file_size: 1000, width: 100, height: 100 },
      ],
      ...extra,
    },
  };
}

function documentUpdate(updateId: number, fileSize: number): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: 600 + updateId,
      chat: { id: Number(CHAT_ID) },
      reply_to_message: { message_id: 77 },
      document: { file_id: "doc-big", file_name: "big.zip", file_size: fileSize },
    },
  };
}

function daemonConfig(): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    includePrefix: true,
    maxMessageLength: 500,
    rateLimitPerMinute: 60,
    pollIntervalMs: 2000,
    telegramBotToken: TOKEN,
    telegramChatId: CHAT_ID,
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: [],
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

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "omc-reply-media-"));
  project = join(home, "project");
  mkdirSync(project, { recursive: true });
  oldEnv = Object.fromEntries(SAVED_KEYS.map((key) => [key, process.env[key]]));
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  reply = await import("../reply-listener.js");
  registry = await import("../session-registry.js");
});

beforeEach(() => {
  telegram.batches.length = 0;
  telegram.requests.length = 0;
  telegram.files = Object.fromEntries(
    ["p1", "p2", "p3", "p4", "p5", "p6"].map((id) => [
      id,
      { filePath: `photos/${id}.jpg`, body: Buffer.concat([JPEG_HEAD, Buffer.from(id)]) },
    ]),
  );
  mockSendToPane.mockClear();
  process.env.OMC_CHANNEL_MEDIA = "1";
  registry.registerMessage({
    platform: "telegram",
    messageId: "77",
    sessionId: "s1",
    tmuxPaneId: "%42",
    tmuxSessionName: "main",
    event: "session-idle",
    createdAt: new Date().toISOString(),
    projectPath: project,
  } satisfies SessionMapping);
  consoleLog = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  consoleLog.mockRestore();
  delete process.env.OMC_CHANNEL_MEDIA;
});

afterAll(() => {
  for (const key of SAVED_KEYS) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  rmSync(home, { recursive: true, force: true });
});

/** A location or venue message as a reply to the registered notification. */
function locationUpdate(updateId: number, parts: Record<string, unknown>): Record<string, unknown> {
  return {
    update_id: updateId,
    message: { message_id: 700 + updateId, chat: { id: Number(CHAT_ID) }, reply_to_message: { message_id: 77 }, ...parts },
  };
}

describe("Telegram locations with OMC_CHANNEL_MEDIA=1", () => {
  it("injects a venue with its name and the place source in the untrusted envelope", async () => {
    telegram.batches.push([
      locationUpdate(6, { venue: { location: { latitude: 50.06, longitude: 19.94 }, title: "Cafe", address: "Main 1" } }),
    ]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    const text = mockSendToPane.mock.calls[0][1];
    expect(text).toContain("[location] 50.06,19.94");
    expect(text).toContain('"name":"Cafe"');
    expect(text).toContain('"source":"place"');
  });

  it("injects a location without live_period as a pin", async () => {
    telegram.batches.push([locationUpdate(7, { location: { latitude: 50.06, longitude: 19.94 } })]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(mockSendToPane.mock.calls[0][1]).toContain('"source":"pin"');
  });
});

describe("Telegram photos with OMC_CHANNEL_MEDIA=1", () => {
  it("saves the three photos of one album into the project inbox and injects them in one message", async () => {
    telegram.batches.push([photoUpdate(1, "p1"), photoUpdate(2, "p2"), photoUpdate(3, "p3")]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    const text = mockSendToPane.mock.calls[0][1];
    const inbox = join(project, ".omc", "inbox", "601");
    expect(text).toContain("co tu jest [attachment: ");
    expect(text.split("[attachment: ")).toHaveLength(4);
    expect(text).toContain(join(inbox, "p1-u.jpg"));
    expect(readdirSync(inbox).sort()).toEqual(["p1-u.jpg", "p2-u.jpg", "p3-u.jpg"]);
    expect(statSync(join(inbox, "p2-u.jpg")).mode & 0o777).toBe(0o600);
    expect(state.telegramLastUpdateId).toBe(3);
  });

  it("refuses a document without a size when getFile reports it over the limit, and asks for the attachment timeout", async () => {
    telegram.files["doc-big"] = { filePath: "documents/big.zip", body: Buffer.alloc(8), reportedSize: 21 * 1024 * 1024 };
    const update = documentUpdate(4, 1) as { message: { document: Record<string, unknown> } };
    delete update.message.document.file_size;
    telegram.batches.push([update]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(telegram.requests.some((request) => request.path.includes("/getFile"))).toBe(true);
    expect(telegram.requests.some((request) => request.path.includes("/file/bot"))).toBe(false);
    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    expect(mockSendToPane.mock.calls[0][1]).toContain("[attachment: skipped: too large (limit 20971520)]");
    for (const request of telegram.requests.filter((r) => r.path.includes("/getFile"))) {
      expect(request.timeout, request.path).toBe(30_000);
    }
  });

  it("names an over-limit document with a too-large note and downloads nothing for it", async () => {
    const overLimit = 21 * 1024 * 1024;
    telegram.batches.push([documentUpdate(4, overLimit)]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(telegram.requests.some((request) => request.path.includes("/getFile"))).toBe(false);
    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    expect(mockSendToPane.mock.calls[0][1]).toContain("[attachment: skipped: too large (limit 20971520)]");
    expect(existsSync(join(project, ".omc", "inbox", "604"))).toBe(false);
  });

  it("tells the session how many files a message without text carried", async () => {
    telegram.batches.push([photoUpdate(8, "p1")]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(mockSendToPane.mock.calls[0][1]).toContain("[user sent 1 attachment(s)] [attachment: ");
    expect(mockSendToPane.mock.calls[0][1]).toContain(join(project, ".omc", "inbox", "608", "p1-u.jpg"));
    for (const request of telegram.requests.filter((r) => r.path.includes("/getFile") || r.path.includes("/file/bot"))) {
      expect(request.timeout, request.path).toBe(30_000);
    }
  });

  it("saves at most 5 photos of a six-photo album", async () => {
    telegram.batches.push([
      photoUpdate(11, "p1"),
      photoUpdate(12, "p2"),
      photoUpdate(13, "p3"),
      photoUpdate(14, "p4"),
      photoUpdate(15, "p5"),
      photoUpdate(16, "p6"),
    ]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(readdirSync(join(project, ".omc", "inbox", "611"))).toHaveLength(5);
    expect(mockSendToPane.mock.calls[0][1].split("[attachment: ")).toHaveLength(6);
  });

  it("keeps today's behaviour without OMC_CHANNEL_MEDIA: a photo without text is not injected", async () => {
    delete process.env.OMC_CHANNEL_MEDIA;
    telegram.batches.push([photoUpdate(5, "p1")]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(telegram.requests.some((request) => request.path.includes("/getFile"))).toBe(false);
    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(state.telegramLastUpdateId).toBe(5);
  });
});
