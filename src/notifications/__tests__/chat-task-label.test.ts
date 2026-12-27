import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { addChatTask, updateChatTasks, type ChatTaskKey } from "../chat-tasks.js";
import { sendDiscordBot, sendSlackBot, sendTelegram } from "../dispatcher.js";
import type { NotificationPayload } from "../types.js";

// Telegram goes through https.request: capture the body the dispatcher writes and answer 200.
const sent = vi.hoisted(() => ({ bodies: [] as string[] }));
const sandbox = vi.hoisted(() => ({ root: `${process.env.TMPDIR ?? "/tmp"}/omc-chat-label-${process.pid}` }));

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((_options: unknown, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as InstanceType<typeof EventEmitter> & { write(chunk: unknown): boolean; end(): void; destroy(): void };
      req.write = (chunk: unknown) => {
        sent.bodies.push(String(chunk));
        return true;
      };
      req.destroy = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter() as InstanceType<typeof EventEmitter> & { statusCode?: number; resume(): void };
          res.statusCode = 200;
          res.resume = () => {};
          callback(res);
          res.emit("data", Buffer.from(JSON.stringify({ ok: true, result: { message_id: 1 } })));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

vi.mock("../../utils/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/paths.js")>()),
  getGlobalOmcStateRoot: () => sandbox.root,
}));

const TELEGRAM_CHAT: ChatTaskKey = { channel: "telegram", chatId: "-1", senderId: "42" };
const DISCORD_CHAT: ChatTaskKey = { channel: "discord-bot", chatId: "chan-1", senderId: "42" };
const SLACK_CHAT: ChatTaskKey = { channel: "slack-bot", chatId: "C1", senderId: "42" };
const TELEGRAM_TOKEN = "123456789:AAEabcdefghijklmnopqrstuvwxyz012345";

const originalSessions = process.env.OMC_CHAT_SESSIONS;

function addTask(key: ChatTaskKey, name: string, paneId: string): void {
  updateChatTasks(key, (record) => {
    addChatTask(record, { name, paneId, server: "4100:1795000000", state: "active" });
  });
}

function payload(message: string, tmuxPaneId?: string): NotificationPayload {
  return {
    event: "session-end",
    sessionId: "sess-1",
    message,
    timestamp: "2026-12-19T00:00:00.000Z",
    tmuxPaneId,
  };
}

function telegramText(): string {
  return (JSON.parse(sent.bodies.at(-1) ?? "{}") as { text?: string }).text ?? "";
}

beforeEach(() => {
  mkdirSync(sandbox.root, { recursive: true });
  sent.bodies.length = 0;
  process.env.OMC_CHAT_SESSIONS = "1";

  addTask(TELEGRAM_CHAT, "a", "%41");
  addTask(TELEGRAM_CHAT, "b", "%42");
  addTask(DISCORD_CHAT, "c", "%51");
  addTask(SLACK_CHAT, "d", "%61");
  addTask(SLACK_CHAT, "e", "%62");
});

afterEach(() => {
  rmSync(sandbox.root, { recursive: true, force: true });
  vi.unstubAllGlobals();
  if (originalSessions === undefined) delete process.env.OMC_CHAT_SESSIONS;
  else process.env.OMC_CHAT_SESSIONS = originalSessions;
});

describe("source label on outgoing results", () => {
  it("puts the task name in front of a Telegram result when the sender has two tasks", async () => {
    await sendTelegram({ enabled: true, botToken: TELEGRAM_TOKEN, chatId: "-1" }, payload("done", "%42"));
    // Markdown is the default parse mode: the bracket of the label is escaped, so Telegram does not read it as a link.
    expect(telegramText()).toBe("\\[b] done");
  });

  it("sends the result without a label when the chat task file cannot be read, instead of losing it", async () => {
    writeFileSync(join(sandbox.root, "chat-tasks.json"), JSON.stringify({ version: 2, records: [] }));

    const result = await sendTelegram({ enabled: true, botToken: TELEGRAM_TOKEN, chatId: "-1" }, payload("done", "%42"));

    expect(result.success).toBe(true);
    expect(telegramText()).toBe("done");
  });

  it("puts the task name in front of a Discord result when the sender has two tasks", async () => {
    addTask(DISCORD_CHAT, "f", "%52");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "m1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await sendDiscordBot({ enabled: true, botToken: "discord-token", channelId: "chan-1" }, payload("done", "%51"));

    const body = JSON.parse(((fetchMock.mock.calls[0] as unknown[])[1] as { body: string }).body) as { content: string };
    expect(body.content).toBe("[c] done");
  });

  it("puts the task name in front of a Slack result when the sender has two tasks", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, ts: "1.2" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await sendSlackBot({ enabled: true, botToken: "xoxb-1", channelId: "C1" }, payload("done", "%61"));

    const body = JSON.parse(((fetchMock.mock.calls[0] as unknown[])[1] as { body: string }).body) as { text: string };
    expect(body.text).toBe("[d] done");
  });

  it("adds no label when the sender has one task in that chat", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "m1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await sendDiscordBot({ enabled: true, botToken: "discord-token", channelId: "chan-1" }, payload("done", "%51"));

    const body = JSON.parse(((fetchMock.mock.calls[0] as unknown[])[1] as { body: string }).body) as { content: string };
    expect(body.content).toBe("done");
  });

  it("adds no label for a pane that belongs to no active task", async () => {
    await sendTelegram({ enabled: true, botToken: TELEGRAM_TOKEN, chatId: "-1" }, payload("done", "%99"));
    expect(telegramText()).toBe("done");
  });

  it("adds no label while OMC_CHAT_SESSIONS is off", async () => {
    delete process.env.OMC_CHAT_SESSIONS;
    await sendTelegram({ enabled: true, botToken: TELEGRAM_TOKEN, chatId: "-1" }, payload("done", "%42"));
    expect(telegramText()).toBe("done");
  });
});
