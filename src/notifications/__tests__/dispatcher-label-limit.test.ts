import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { addChatTask, updateChatTasks, type ChatTaskKey } from "../chat-tasks.js";
import { sendDiscordBot, sendTelegram } from "../dispatcher.js";
import type { NotificationPayload } from "../types.js";

// Telegram goes through https.request: capture each body the dispatcher writes and answer 200.
const sent = vi.hoisted(() => ({ bodies: [] as string[] }));
const sandbox = vi.hoisted(() => ({ root: "" }));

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
const TELEGRAM_TOKEN = "123456789:AAEabcdefghijklmnopqrstuvwxyz012345";

// The label of the Discord task: 28 characters, which the first cut of the text (at the newline after 1975 characters)
// would push past 2000 if the label were not counted.
const DISCORD_TASK = "long-task-name-0123456789";
const DISCORD_LABEL = `[${DISCORD_TASK}] `;
const DISCORD_TEXT = `${"b".repeat(1000)}\n${"a".repeat(974)}\n${"c".repeat(100)}`;

// The first cut of the text (at the newline after 4088 characters) would put a 12-character head ahead of 4088 characters,
// past 4096. The head is the tag line and the escaped label "\[b] ".
const TELEGRAM_TEXT = `${"b".repeat(2500)}\n${"a".repeat(1587)}\n${"c".repeat(100)}`;

function addTask(key: ChatTaskKey, name: string, paneId: string): void {
  updateChatTasks(key, (record) => {
    addChatTask(record, { name, paneId, server: "4100:1795000000", state: "active" });
  });
}

function payload(message: string, event: NotificationPayload["event"], tmuxPaneId: string): NotificationPayload {
  return { event, sessionId: "sess-1", message, timestamp: "2026-12-31T00:00:00.000Z", tmuxPaneId };
}

beforeEach(() => {
  sandbox.root = mkdtempSync(join(tmpdir(), "dispatcher-label-limit-"));
  sent.bodies.length = 0;
  vi.stubEnv("HOME", sandbox.root);
  vi.stubEnv("OMC_CHANNEL_MEDIA", "1");
  vi.stubEnv("OMC_CHAT_SESSIONS", "1");
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) vi.stubEnv(name, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(sandbox.root, { recursive: true, force: true });
});

describe("long notifications with a task label or tags on OMC_CHANNEL_MEDIA=1", () => {
  it("keeps every Discord part within 2000 characters, the task label included, and the whole text", async () => {
    addTask(DISCORD_CHAT, DISCORD_TASK, "%51");
    addTask(DISCORD_CHAT, "d", "%52");
    const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => new Response(JSON.stringify({ id: "m1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendDiscordBot(
      { enabled: true, botToken: "discord-token", channelId: "chan-1" },
      payload(DISCORD_TEXT, "session-idle", "%51"),
    );

    expect(result.success).toBe(true);
    const contents = fetchMock.mock.calls.map((call) => (JSON.parse(call[1].body) as { content: string }).content);
    expect(contents.length).toBeGreaterThan(1);
    for (const content of contents) {
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content.startsWith(DISCORD_LABEL)).toBe(true);
    }
    expect(contents.map((content) => content.slice(DISCORD_LABEL.length)).join("\n")).toBe(DISCORD_TEXT);
  });

  it("keeps every Telegram part within 4096 characters, the escaped task label and the tag line included, and the whole text", async () => {
    addTask(TELEGRAM_CHAT, "a", "%41");
    addTask(TELEGRAM_CHAT, "b", "%42");

    const result = await sendTelegram(
      { enabled: true, botToken: TELEGRAM_TOKEN, chatId: "-1", tagList: ["@alice"] },
      payload(TELEGRAM_TEXT, "session-end", "%42"),
    );

    expect(result.success).toBe(true);
    const texts = sent.bodies.map((body) => (JSON.parse(body) as { text: string }).text);
    expect(texts.length).toBeGreaterThan(1);
    // The Markdown default escapes the bracket of the label, and each part carries the tag line above it.
    const head = "@alice\n\\[b] ";
    for (const text of texts) {
      expect(text.length).toBeLessThanOrEqual(4096);
      expect(text.startsWith(head)).toBe(true);
    }
    expect(texts.map((text) => text.slice(head.length)).join("\n")).toBe(TELEGRAM_TEXT);
  });
});
