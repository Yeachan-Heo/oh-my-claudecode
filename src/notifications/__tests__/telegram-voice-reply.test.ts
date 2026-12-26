import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { DispatchResult, TelegramNotificationConfig } from "../types.js";

// One fake Telegram endpoint: every request is recorded with its path and body. sendMessage and sendVoice succeed.
const telegram = vi.hoisted(() => ({
  requests: [] as Array<{ path: string; body: Buffer }>,
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: vi.fn((options: { path: string }, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as import("node:events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        setTimeout(ms: number): unknown;
        end(chunk?: Buffer | string): void;
      };
      const record = { path: options.path, body: Buffer.alloc(0) };
      telegram.requests.push(record);
      req.write = (chunk: Buffer | string) => {
        record.body = Buffer.concat([record.body, Buffer.from(chunk)]);
        return true;
      };
      req.destroy = () => {};
      // ClientRequest has setTimeout; the upload sets the response wait after the file is sent.
      req.setTimeout = () => req;
      req.end = (chunk?: Buffer | string) => {
        if (chunk !== undefined) req.write(chunk);
        setImmediate(() => {
          const res = new EventEmitter() as import("node:events").EventEmitter & Record<string, unknown>;
          res.statusCode = 200;
          callback(res);
          const messageId = options.path.endsWith("/sendVoice") ? 556 : 555;
          res.emit("data", Buffer.from(JSON.stringify({ ok: true, result: { message_id: messageId } })));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

const TOKEN = "123456:ABC_def-GHI";
const CHAT_ID = "-1001";
const telegramConfig: TelegramNotificationConfig = { enabled: true, botToken: TOKEN, chatId: CHAT_ID };

const mockGetNotificationConfig = vi.fn<() => unknown>(() => ({ enabled: true, telegram: telegramConfig }));
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: () => mockGetNotificationConfig(),
  isEventEnabled: () => true,
}));

vi.mock("../tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tmux.js")>()),
  getCurrentTmuxPaneId: () => "%42",
  getCurrentTmuxSession: () => "main",
}));

import { dispatchNotifications, sendTelegramVoice } from "../dispatcher.js";

// The real dispatch runs unless a test queues its result, so a dispatch timeout can be produced without waiting for it.
vi.mock("../dispatcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../dispatcher.js")>();
  return { ...actual, dispatchNotifications: vi.fn(actual.dispatchNotifications) };
});

// Loaded in beforeAll: the reply listener reads its state directory when it is first imported, so OMC_HOME must be set first.
let notify: typeof import("../index.js").notify;
let registry: typeof import("../session-registry.js");

let home: string;
let binDir: string;
let emptyDir: string;
let oldPath: string | undefined;
let consoleError: ReturnType<typeof vi.spyOn>;

const SAVED_KEYS = ["OMC_HOME", "HOME", "USERPROFILE", "OMC_TELEGRAM", "OMC_NOTIFY_VERBOSITY", "OMC_NOTIFY_LAST_REPLY", "OMC_VOICE_TELEGRAM_REPLY", "OMC_VOICE_TTS_WAV_CMD", "FAKE_FFMPEG_LOG", "FAKE_TTS_LOG", "CLAUDE_CONFIG_DIR"];
const oldEnv: Record<string, string | undefined> = {};

/** A tiny executable run by the same Node binary: no shell, no PATH lookup of node. */
function writeExecutable(name: string, source: string): string {
  const path = join(binDir, name);
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o755);
  return path;
}

function bodyOf(path: string): string[] {
  return telegram.requests.filter((request) => request.path.endsWith(path)).map((request) => request.body.toString("latin1"));
}

function writeVoiceOrigin(at: string, sessionId = "s"): void {
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "state", "reply-listener-state.json"), JSON.stringify({ voiceOrigin: { at, sessionId } }));
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "omc-telegram-voice-reply-"));
  binDir = join(home, "bin");
  emptyDir = join(home, "empty");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(emptyDir, { recursive: true });
  for (const key of SAVED_KEYS) oldEnv[key] = process.env[key];
  oldPath = process.env.PATH;
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  ({ notify } = await import("../index.js"));
  registry = await import("../session-registry.js");
  // Text-to-speech: copies the text file to the audio path, and logs its arguments (the voice is the third).
  writeExecutable(
    "tts",
    `const fs = require("fs");
const [text, audio] = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TTS_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
fs.copyFileSync(text, audio);
`,
  );
  // ffmpeg: logs its arguments, then copies the input to the output (the last argument).
  writeExecutable(
    "ffmpeg",
    `const fs = require("fs");
const args = process.argv.slice(2);
const input = args[args.indexOf("-i") + 1];
const output = args[args.length - 1];
fs.appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify(args) + "\\n");
fs.copyFileSync(input, output);
`,
  );
});

beforeEach(() => {
  telegram.requests.length = 0;
  rmSync(join(home, "state"), { recursive: true, force: true });
  rmSync(join(home, "ffmpeg.log"), { force: true });
  rmSync(join(home, "tts.log"), { force: true });
  rmSync(join(home, "claude"), { recursive: true, force: true });
  mkdirSync(join(home, "claude"), { recursive: true });
  process.env.FAKE_FFMPEG_LOG = join(home, "ffmpeg.log");
  process.env.FAKE_TTS_LOG = join(home, "tts.log");
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_NOTIFY_VERBOSITY = "session";
  // Telegram is dispatched only when its OMC_* switch is set for the session (getEnabledPlatforms). Without it no text
  // message is sent, and the voice note that replies to it is never attempted.
  process.env.OMC_TELEGRAM = "1";
  process.env.OMC_VOICE_TELEGRAM_REPLY = "1";
  process.env.OMC_NOTIFY_LAST_REPLY = "1";
  process.env.OMC_VOICE_TTS_WAV_CMD = `${join(binDir, "tts")} {text_path} {audio_path} {voice}`;
  process.env.PATH = `${binDir}${delimiter}${oldPath ?? ""}`;
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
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

describe("sendTelegramVoice", () => {
  it("posts the OGG file as multipart to sendVoice with the reply target", async () => {
    const oggPath = join(home, "reply.ogg");
    writeFileSync(oggPath, "OggS-test-bytes");

    const result = await sendTelegramVoice(telegramConfig, { oggPath, replyTo: "42" });

    expect(result).toEqual({ platform: "telegram", success: true, messageId: "556" });
    expect(telegram.requests).toHaveLength(1);
    expect(telegram.requests[0].path).toBe(`/bot${TOKEN}/sendVoice`);
    const [body] = bodyOf("/sendVoice");
    expect(body).toContain('name="voice"; filename="reply.ogg"');
    expect(body).toContain('name="reply_to_message_id"\r\n\r\n42\r\n');
    expect(body).toContain("OggS-test-bytes");
  });

  it("sends no request when the file is missing", async () => {
    const result = await sendTelegramVoice(telegramConfig, { oggPath: join(home, "missing.ogg") });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Cannot read file (ENOENT)");
    expect(telegram.requests).toHaveLength(0);
  });
});

describe("session-idle voice note after a dispatch timeout", () => {
  const timedOut: DispatchResult = {
    event: "session-idle",
    anySuccess: false,
    results: [{ platform: "telegram", success: false, error: "Dispatch timeout" }],
  };
  // Telegram was not attempted here: only another platform's send is still pending at the deadline.
  const otherTimedOut: DispatchResult = {
    event: "session-idle",
    anySuccess: false,
    results: [{ platform: "discord", success: false, error: "Dispatch timeout" }],
  };

  it.each(["Dispatch timeout", "Request timeout"])("sends no voice note and logs why when the text ends in %s, with no message id to reply to", async (error) => {
    writeVoiceOrigin(new Date().toISOString());
    vi.mocked(dispatchNotifications).mockResolvedValueOnce({ ...timedOut, results: [{ platform: "telegram", success: false, error }] });

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
    expect(consoleError.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n")).toContain(
      `${error}: no Telegram message id, so no voice note was sent`,
    );
    expect(readFileSync(join(home, "state", "reply-listener.log"), "utf-8")).toContain(
      `voice reply not sent: ${error}: no Telegram message id`,
    );
  });

  it("replies to the delivered Telegram text when only another platform timed out", async () => {
    writeVoiceOrigin(new Date().toISOString());
    vi.mocked(dispatchNotifications).mockResolvedValueOnce({
      event: "session-idle",
      anySuccess: true,
      results: [{ platform: "telegram", success: true, messageId: "555" }, ...otherTimedOut.results],
    });

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(1);
    expect(bodyOf("/sendVoice")[0]).toContain('name="reply_to_message_id"\r\n\r\n555\r\n');
  });

  it("logs nothing about the voice note when Telegram is off for session-idle", async () => {
    mockGetNotificationConfig.mockReturnValueOnce({
      enabled: true,
      telegram: telegramConfig,
      events: { "session-idle": { enabled: true, telegram: { enabled: false } } },
    });
    writeVoiceOrigin(new Date().toISOString());
    vi.mocked(dispatchNotifications).mockResolvedValueOnce(otherTimedOut);

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(consoleError.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n")).not.toContain("Dispatch timeout");
  });

  it("logs nothing about the voice note when no voice message is waiting for a reply", async () => {
    writeVoiceOrigin(new Date(Date.now() - 20 * 60_000).toISOString());
    vi.mocked(dispatchNotifications).mockResolvedValueOnce(timedOut);

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(consoleError.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n")).not.toContain("voice reply not sent");
  });

  it("logs nothing about the voice note when Telegram is not switched on for the session", async () => {
    delete process.env.OMC_TELEGRAM;
    writeVoiceOrigin(new Date().toISOString());
    vi.mocked(dispatchNotifications).mockResolvedValueOnce(otherTimedOut);

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(consoleError.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n")).not.toContain("voice reply not sent");
  });
});

describe("session-idle reply as a voice note", () => {
  it("sends the reply as OGG/Opus when the last voice message is less than 10 minutes old", async () => {
    writeVoiceOrigin(new Date(Date.now() - 2 * 60_000).toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(1);
    expect(bodyOf("/sendVoice")[0]).toContain("Done");
    const ffmpegCalls = readFileSync(join(home, "ffmpeg.log"), "utf-8");
    expect(ffmpegCalls).toContain("libopus");
  });

  it("sends nothing by voice when the last voice message is more than 10 minutes old", async () => {
    writeVoiceOrigin(new Date(Date.now() - 20 * 60_000).toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
    expect(bodyOf("/sendMessage")).toHaveLength(1);
  });

  it("sends nothing by voice when no voice message has been received", async () => {
    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
  });

  it("sends nothing by voice without OMC_NOTIFY_LAST_REPLY=1, because the voice note reads the same reply text", async () => {
    delete process.env.OMC_NOTIFY_LAST_REPLY;
    writeVoiceOrigin(new Date().toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
    expect(bodyOf("/sendMessage")).toHaveLength(1);
  });

  it("sends nothing by voice without OMC_VOICE_TELEGRAM_REPLY=1", async () => {
    delete process.env.OMC_VOICE_TELEGRAM_REPLY;
    writeVoiceOrigin(new Date().toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
  });

  it("logs why and sends no voice note when ffmpeg is missing", async () => {
    process.env.PATH = emptyDir;
    writeVoiceOrigin(new Date().toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
    expect(bodyOf("/sendMessage")).toHaveLength(1);
    expect(consoleError.mock.calls.map((call: unknown[]) => String(call[0] ?? "")).join("\n")).toContain("ffmpeg is not installed");
    // The Stop-hook child runs detached with stdio ignored, so the reason must reach the reply-listener log as well.
    expect(readFileSync(join(home, "state", "reply-listener.log"), "utf-8")).toContain("voice reply not sent: ffmpeg is not installed");
  });

  it("registers the voice note's message id, so a reply to the voice note reaches the session", async () => {
    writeVoiceOrigin(new Date().toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(1);
    expect(registry.lookupByMessageId("telegram", "556")).toMatchObject({ sessionId: "s", tmuxPaneId: "%42" });
  });

  it("sends nothing by voice when the last voice message went to another session", async () => {
    writeVoiceOrigin(new Date().toISOString(), "other-session");

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
    expect(bodyOf("/sendMessage")).toHaveLength(1);
  });

  it("renders the voice note in the voice set in voice.voiceId", async () => {
    writeFileSync(join(home, "claude", ".omc-config.json"), JSON.stringify({ voice: { voiceId: "pl-voice" } }));
    writeVoiceOrigin(new Date().toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(1);
    const calls = readFileSync(join(home, "tts.log"), "utf-8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(calls[calls.length - 1]?.[2]).toBe("pl-voice");
  });

  it("sends no voice note when the event config turns Telegram off for session-idle", async () => {
    mockGetNotificationConfig.mockReturnValueOnce({
      enabled: true,
      telegram: telegramConfig,
      events: { "session-idle": { enabled: true, telegram: { enabled: false } } },
    });
    writeVoiceOrigin(new Date().toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")).toHaveLength(0);
  });

  it("sends the voice note to the chat that the event config names, as the text message", async () => {
    mockGetNotificationConfig.mockReturnValueOnce({
      enabled: true,
      telegram: telegramConfig,
      events: { "session-idle": { enabled: true, telegram: { enabled: true, chatId: "-2002" } } },
    });
    writeVoiceOrigin(new Date().toISOString());

    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "Done." });

    expect(bodyOf("/sendVoice")[0]).toContain('name="chat_id"\r\n\r\n-2002\r\n');
  });
});
