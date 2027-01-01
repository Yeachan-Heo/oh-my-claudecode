import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ReplyListenerDaemonConfig, ReplyListenerState } from "../reply-listener.js";
import type { SessionMapping } from "../session-registry.js";

// One fake Telegram endpoint. getUpdates returns the queued batches, getFile and the file download serve the
// voice bytes, sendMessage succeeds. Every request is recorded with its path and method.
const telegram = vi.hoisted(() => ({
  batches: [] as unknown[][],
  requests: [] as Array<{ method: string; path: string; body: string }>,
  files: {} as Record<string, { filePath: string; body: Buffer }>,
  offsetSeenAtFirstDownload: undefined as number | null | undefined,
  stateFile: "",
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  const { readFileSync } = await import("node:fs");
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
    request: vi.fn((options: { path: string; method?: string }, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as import("node:events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        end(chunk?: Buffer | string): void;
      };
      const path = options.path;
      const method = options.method ?? "GET";
      let body = "";
      req.write = (chunk: Buffer | string) => {
        body += chunk.toString();
        return true;
      };
      req.destroy = () => {};
      req.end = () => {
        telegram.requests.push({ method, path, body });
        if (path.includes("/getUpdates")) {
          answer(callback, 200, json({ ok: true, result: telegram.batches.shift() ?? [] }));
        } else if (path.includes("/getFile?file_id=")) {
          if (telegram.offsetSeenAtFirstDownload === undefined) {
            telegram.offsetSeenAtFirstDownload = existsSync(telegram.stateFile)
              ? JSON.parse(readFileSync(telegram.stateFile, "utf-8")).telegramLastUpdateId
              : null;
          }
          const fileId = decodeURIComponent(path.split("file_id=")[1]);
          const file = telegram.files[fileId];
          if (!file) return answer(callback, 400, json({ ok: false }));
          answer(callback, 200, json({ ok: true, result: { file_id: fileId, file_size: file.body.length, file_path: file.filePath } }));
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
  providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
  capturePaneContent: () => "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n",
  sendToPane: (paneId: string, text: string, enter: boolean) => mockSendToPane(paneId, text, enter),
  sendToPaneOutcome: (paneId: string, text: string, enter: boolean) =>
    mockSendToPane(paneId, text, enter) ? "delivered" : "not_attempted",
}));

const TOKEN = "123456:ABC_def-GHI";
const CHAT_ID = "-1001";
const SENDER_ID = "555";
const OVER_LIMIT_BYTES = 21 * 1024 * 1024;

type ReplyModule = typeof import("../reply-listener.js");
type RegistryModule = typeof import("../session-registry.js");

let home: string;
let binDir: string;
let ffmpegLog: string;
let sttLog: string;
let oldPath: string | undefined;
let oldEnv: Record<string, string | undefined>;
let reply: ReplyModule;
let registry: RegistryModule;
let consoleLog: ReturnType<typeof vi.spyOn>;

const SAVED_KEYS = ["OMC_HOME", "HOME", "USERPROFILE", "OMC_VOICE_TELEGRAM", "OMC_VOICE_STT_CMD", "FAKE_FFMPEG_LOG", "FAKE_STT_LOG"];

/** A tiny executable run by the same Node binary: no shell, no PATH lookup of node. */
function writeExecutable(name: string, source: string): string {
  const path = join(binDir, name);
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o755);
  return path;
}

function writeFakeTools(): void {
  // ffmpeg: logs its arguments and the input mode, then copies the input to the output (the last argument).
  writeExecutable(
    "ffmpeg",
    `const fs = require("fs");
const args = process.argv.slice(2);
const input = args[args.indexOf("-i") + 1];
const output = args[args.length - 1];
fs.appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify({ args, mode: fs.statSync(input).mode & 0o777 }) + "\\n");
fs.copyFileSync(input, output);
`,
  );
  // speech recognizer: a SLOW recording sleeps past the 60 s limit, a SILENT one prints nothing, others say a sentence.
  writeExecutable(
    "stt",
    `const fs = require("fs");
const audio = process.argv[2];
const head = fs.readFileSync(audio).toString("utf8", 0, 4);
if (head === "SLOW") {
  fs.appendFileSync(process.env.FAKE_STT_LOG, "started\\n");
  setTimeout(() => {}, 70000);
} else if (head === "SEPA") {
  process.stdout.write("x".repeat(30) + "\\uE000" + "tail\\n");
} else if (head !== "SILE") {
  process.stdout.write("list the files\\n");
}
`,
  );
}

function voiceUpdate(updateId: number, media: Record<string, unknown>): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: 500 + updateId,
      chat: { id: Number(CHAT_ID) },
      from: { id: Number(SENDER_ID) },
      reply_to_message: { message_id: 77 },
      voice: media,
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
    authorizedTelegramUserIds: [SENDER_ID],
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

function readLog(): string {
  const path = join(home, "state", "reply-listener.log");
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

function fakeFfmpegCalls(): Array<{ args: string[]; mode: number }> {
  if (!existsSync(ffmpegLog)) return [];
  return readFileSync(ffmpegLog, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "omc-reply-voice-"));
  binDir = join(home, "bin");
  mkdirSync(binDir, { recursive: true });
  ffmpegLog = join(home, "ffmpeg.log");
  sttLog = join(home, "stt.log");
  oldEnv = Object.fromEntries(SAVED_KEYS.map((key) => [key, process.env[key]]));
  oldPath = process.env.PATH;
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FAKE_FFMPEG_LOG = ffmpegLog;
  process.env.FAKE_STT_LOG = sttLog;
  process.env.PATH = `${binDir}${delimiter}${oldPath ?? ""}`;
  writeFakeTools();
  telegram.stateFile = join(home, "state", "reply-listener-state.json");
  reply = await import("../reply-listener.js");
  registry = await import("../session-registry.js");
});

beforeEach(() => {
  telegram.batches.length = 0;
  telegram.requests.length = 0;
  telegram.files = {
    f1: { filePath: "v.oga", body: Buffer.from("FAST") },
    slow: { filePath: "slow.oga", body: Buffer.from("SLOW") },
    silent: { filePath: "silent.oga", body: Buffer.from("SILE") },
    sepa: { filePath: "sepa.oga", body: Buffer.from("SEPA") },
  };
  telegram.offsetSeenAtFirstDownload = undefined;
  mockSendToPane.mockClear();
  rmSync(join(home, "state", "reply-listener-state.json"), { force: true });
  rmSync(join(home, "state", "reply-listener.log"), { force: true });
  rmSync(ffmpegLog, { force: true });
  rmSync(sttLog, { force: true });
  process.env.OMC_VOICE_TELEGRAM = "1";
  process.env.OMC_VOICE_STT_CMD = join(binDir, "stt") + " {audio_path}";
  delete process.env.OMC_VOICE_STT_URL;
  registry.registerMessage({
    platform: "telegram",
    messageId: "77",
    sessionId: "s1",
    tmuxPaneId: "%42",
    tmuxSessionName: "main",
    event: "session-idle",
    createdAt: new Date().toISOString(),
  } satisfies SessionMapping);
  consoleLog = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  consoleLog.mockRestore();
  delete process.env.OMC_VOICE_TELEGRAM;
  delete process.env.OMC_VOICE_STT_CMD;
});

afterAll(() => {
  for (const key of SAVED_KEYS) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  if (oldPath === undefined) delete process.env.PATH;
  else process.env.PATH = oldPath;
  rmSync(home, { recursive: true, force: true });
});

describe("Telegram voice messages", () => {
  it("transcribes a voice message, injects it as [voice] text and removes the download", async () => {
    telegram.batches.push([voiceUpdate(10, { file_id: "f1", duration: 5, file_size: 1000 })]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    expect(mockSendToPane.mock.calls[0][1]).toContain("[voice] list the files");
    expect(state.messagesInjected).toBe(1);
    const [download] = fakeFfmpegCalls();
    expect(download.mode).toBe(0o600);
    const input = download.args[download.args.indexOf("-i") + 1];
    expect(existsSync(input)).toBe(false);
  });

  it("caps the converted WAV at 120 seconds with -t after the input", async () => {
    telegram.batches.push([voiceUpdate(10, { file_id: "f1", duration: 5, file_size: 1000 })]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    const [convert] = fakeFfmpegCalls();
    const limit = convert.args.indexOf("-t");
    expect(limit).toBeGreaterThan(convert.args.indexOf("-i"));
    expect(convert.args[limit + 1]).toBe("120");
  });

  it("confirms an injected voice message to the chat as a reply to that message", async () => {
    telegram.batches.push([voiceUpdate(10, { file_id: "f1", duration: 5, file_size: 1000 })]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    const confirmations = telegram.requests.filter((request) => request.path.endsWith("/sendMessage"));
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0].path).toBe(`/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(confirmations[0].body)).toEqual({
      chat_id: CHAT_ID,
      text: "Injected into Claude Code session.",
      reply_to_message_id: 510,
    });
  });

  it("sends no confirmation for a voice message that produced no text", async () => {
    telegram.batches.push([voiceUpdate(30, { file_id: "silent", duration: 5 })]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(telegram.requests.some((request) => request.path.endsWith("/sendMessage"))).toBe(false);
  });

  it("persists the update offset before the first download request", async () => {
    telegram.batches.push([voiceUpdate(10, { file_id: "f1", duration: 5, file_size: 1000 })]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(telegram.offsetSeenAtFirstDownload).toBe(10);
  });

  it("keeps the voice origin mark, with the session it went to, after an injected voice message", async () => {
    telegram.batches.push([voiceUpdate(10, { file_id: "f1", duration: 5, file_size: 1000 })]);
    const before = Date.now();

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    const saved = JSON.parse(readFileSync(telegram.stateFile, "utf-8"));
    expect(Date.parse(saved.voiceOrigin.at)).toBeGreaterThanOrEqual(before);
    expect(saved.voiceOrigin.sessionId).toBe("s1");
  });

  it("drops a voice message longer than 120 seconds without downloading it", async () => {
    telegram.batches.push([voiceUpdate(11, { file_id: "f1", duration: 900, file_size: 1000 })]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(telegram.requests.some((request) => request.path.includes("/getFile"))).toBe(false);
    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(state.telegramLastUpdateId).toBe(11);
    expect(readLog()).toContain("Voice message 511 dropped: longer than 120 seconds");
  });

  it("drops a voice message over 20 MB without downloading it", async () => {
    telegram.batches.push([voiceUpdate(12, { file_id: "f1", duration: 5, file_size: OVER_LIMIT_BYTES })]);

    await reply.pollTelegram(daemonConfig(), daemonState(), new reply.RateLimiter(60));

    expect(telegram.requests.some((request) => request.path.includes("/getFile"))).toBe(false);
    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(readLog()).toContain("Voice message 512 dropped: larger than 20 MB");
  });

  it("gives up on a recognizer that runs past 60 seconds and then handles the next update", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    telegram.batches.push([voiceUpdate(20, { file_id: "slow", duration: 5 })]);
    const state = daemonState();
    const config = daemonConfig();
    const limiter = new reply.RateLimiter(60);

    const slow = reply.pollTelegram(config, state, limiter);
    // The recognizer writes its marker after it has started, and the 60 s timer is armed in the same tick as the spawn.
    while (!existsSync(sttLog)) await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(60_000);
    await slow;

    expect(readLog()).toContain("passed the time limit of 60000 ms");
    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(state.telegramLastUpdateId).toBe(20);

    telegram.batches.push([voiceUpdate(21, { file_id: "f1", duration: 5 })]);
    await reply.pollTelegram(config, state, limiter);

    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    expect(mockSendToPane.mock.calls[0][1]).toContain("[voice] list the files");
    expect(state.telegramLastUpdateId).toBe(21);
  });

  it("logs and injects nothing when the recognizer hears no speech", async () => {
    telegram.batches.push([voiceUpdate(30, { file_id: "silent", duration: 5 })]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(readLog()).toContain("Voice message 530 produced no text");
    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(state.telegramLastUpdateId).toBe(30);
  });

  it("keeps today's behaviour without OMC_VOICE_TELEGRAM: no download, offset advanced", async () => {
    delete process.env.OMC_VOICE_TELEGRAM;
    telegram.batches.push([voiceUpdate(40, { file_id: "f1", duration: 5, file_size: 1000 })]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(telegram.requests.some((request) => request.path.includes("/getFile"))).toBe(false);
    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(state.telegramLastUpdateId).toBe(40);
  });

  it("cuts a transcript at maxMessageLength even when the recognizer prints the separator", async () => {
    const savedTextFile = process.env.OMC_REPLY_TEXT_FILE;
    process.env.OMC_REPLY_TEXT_FILE = "0";
    try {
      telegram.batches.push([voiceUpdate(50, { file_id: "sepa", duration: 5, file_size: 1000 })]);

      await reply.pollTelegram({ ...daemonConfig(), includePrefix: false, maxMessageLength: 20 }, daemonState(), new reply.RateLimiter(60));

      expect(mockSendToPane).toHaveBeenCalledTimes(1);
      expect(mockSendToPane.mock.calls[0][1]).toBe(`[voice] ${"x".repeat(12)}`);
    } finally {
      if (savedTextFile === undefined) delete process.env.OMC_REPLY_TEXT_FILE;
      else process.env.OMC_REPLY_TEXT_FILE = savedTextFile;
    }
  });
});

describe("Telegram voice messages with OMC_CHANNELS_OPS=1", () => {
  beforeEach(() => {
    process.env.OMC_CHANNELS_OPS = "1";
  });

  afterEach(() => {
    delete process.env.OMC_CHANNELS_OPS;
  });

  it("queues the transcript, injects it on the next drain and records the voice origin then", async () => {
    telegram.batches.push([voiceUpdate(10, { file_id: "f1", duration: 5, file_size: 1000 })]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(state.telegramLastUpdateId).toBe(10);

    await reply.drainIngressQueue(daemonConfig(), state, new reply.RateLimiter(60));

    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    expect(mockSendToPane.mock.calls[0][1]).toContain("[voice] list the files");
    expect(state.messagesInjected).toBe(1);
    expect(state.voiceOrigin?.sessionId).toBe("s1");
  });
});

describe("Telegram text messages", () => {
  it("cuts a long reply at maxMessageLength even when the sender types the separator", async () => {
    const savedTextFile = process.env.OMC_REPLY_TEXT_FILE;
    process.env.OMC_REPLY_TEXT_FILE = "0";
    try {
      telegram.batches.push([
        { update_id: 60, message: { message_id: 560, chat: { id: Number(CHAT_ID) }, from: { id: Number(SENDER_ID) }, reply_to_message: { message_id: 77 }, text: `${"x".repeat(30)}\uE000tail` } },
      ]);

      await reply.pollTelegram({ ...daemonConfig(), includePrefix: false, maxMessageLength: 20 }, daemonState(), new reply.RateLimiter(60));

      expect(mockSendToPane).toHaveBeenCalledTimes(1);
      expect(mockSendToPane.mock.calls[0][1]).toBe("x".repeat(20));
    } finally {
      if (savedTextFile === undefined) delete process.env.OMC_REPLY_TEXT_FILE;
      else process.env.OMC_REPLY_TEXT_FILE = savedTextFile;
    }
  });
});
