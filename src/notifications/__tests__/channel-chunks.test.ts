import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// One fake Telegram endpoint: every sendMessage body is recorded with its text.
const telegram = vi.hoisted(() => ({ texts: [] as string[] }));

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: vi.fn((_options: { path: string }, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as import("node:events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        end(chunk?: Buffer | string): void;
      };
      let body = "";
      req.write = (chunk: Buffer | string) => {
        body += Buffer.from(chunk).toString("utf-8");
        return true;
      };
      req.destroy = () => {};
      req.end = (chunk?: Buffer | string) => {
        if (chunk !== undefined) req.write(chunk);
        telegram.texts.push((JSON.parse(body) as { text: string }).text);
        setImmediate(() => {
          const res = new EventEmitter() as import("node:events").EventEmitter & Record<string, unknown>;
          res.statusCode = 200;
          callback(res);
          res.emit("data", Buffer.from(JSON.stringify({ ok: true, result: { message_id: 1 } })));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

import { sendDiscordBot, sendSlackBot, sendTelegram } from "../dispatcher.js";

/** Lines of 99 characters and a line feed: 5000 characters in all, with a line end every 100 characters. */
const longText = Array.from({ length: 50 }, (_, index) => `${String(index).padStart(2, "0")}${"x".repeat(97)}`).join("\n");

const TOKEN = "123456:ABC_def-GHI";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  telegram.texts.length = 0;
  process.env.OMC_CHANNEL_MEDIA = "1";
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, id: "9", ts: "1.2" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OMC_CHANNEL_MEDIA;
});

describe("long notifications with OMC_CHANNEL_MEDIA=1", () => {
  it("sends a 5000-character Telegram text as two messages of at most 4096 characters, split at a line end", async () => {
    const result = await sendTelegram(
      { enabled: true, botToken: TOKEN, chatId: "-1001", parseMode: "Markdown" },
      { event: "session-idle", sessionId: "s", message: longText, timestamp: "t" },
    );

    expect(result.success).toBe(true);
    expect(telegram.texts).toHaveLength(2);
    for (const text of telegram.texts) expect(text.length).toBeLessThanOrEqual(4096);
    expect(telegram.texts.join("\n")).toBe(longText);
  });

  it("sends a 2500-character Discord text as two messages of at most 2000 characters", async () => {
    await sendDiscordBot(
      { enabled: true, botToken: "bot-token", channelId: "123" },
      { event: "session-idle", sessionId: "s", message: `${longText.slice(0, 2500)}`, timestamp: "t" },
    );

    const contents = fetchMock.mock.calls.map((call) => (JSON.parse((call[1] as { body: string }).body) as { content: string }).content);
    expect(contents).toHaveLength(2);
    for (const content of contents) expect(content.length).toBeLessThanOrEqual(2000);
  });

  it("sends a 9000-character Slack text as two messages of at most 8000 characters", async () => {
    const message = `${longText}\n${longText}`.slice(0, 9000);
    await sendSlackBot({ enabled: true, botToken: "xoxb-test", channelId: "C1" }, { event: "session-idle", sessionId: "s", message, timestamp: "t" });

    const texts = fetchMock.mock.calls.map((call) => (JSON.parse((call[1] as { body: string }).body) as { text: string }).text);
    expect(texts).toHaveLength(2);
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(8000);
  });
});

describe("long notifications without the switch", () => {
  it("keeps today's behaviour: one Telegram message with the whole text", async () => {
    delete process.env.OMC_CHANNEL_MEDIA;

    await sendTelegram(
      { enabled: true, botToken: TOKEN, chatId: "-1001", parseMode: "Markdown" },
      { event: "session-idle", sessionId: "s", message: longText, timestamp: "t" },
    );

    expect(telegram.texts).toEqual([longText]);
  });
});
