import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NotificationConfig, ReplyConfig } from "../../notifications/types.js";
import { appendRoomEvent } from "../../notifications/room-events.js";

const paths = vi.hoisted(() => ({ root: "" }));
const telegram = vi.hoisted(() => ({
  requests: [] as Array<{ options: Record<string, unknown>; body: Buffer }>,
  status: 200,
  responseBody: JSON.stringify({ ok: true, result: { message_id: 12 } }),
}));

vi.mock("../../utils/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/paths.js")>();
  return { ...actual, getGlobalOmcStateRoot: () => paths.root };
});

vi.mock("../../notifications/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../notifications/config.js")>();
  return { ...actual, getNotificationConfig: vi.fn(), getReplyConfig: vi.fn() };
});

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const record = { options, body: Buffer.alloc(0) };
      telegram.requests.push(record);
      const req = new EventEmitter() as import("events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        end(chunk?: Buffer | string): void;
      };
      req.write = (chunk: Buffer | string) => {
        record.body = Buffer.concat([record.body, Buffer.from(chunk)]);
        return true;
      };
      req.destroy = () => {};
      req.end = (chunk?: Buffer | string) => {
        if (chunk !== undefined) req.write(chunk);
        setImmediate(() => {
          const res = new EventEmitter() as import("events").EventEmitter & Record<string, unknown>;
          res.statusCode = telegram.status;
          res.headers = {};
          callback(res);
          res.emit("data", Buffer.from(telegram.responseBody));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

import { getNotificationConfig, getReplyConfig } from "../../notifications/config.js";
import { buildAllTools } from "../../mcp/tool-registry.js";

// Shaped like a Telegram bot token, so the redaction rule for a bare token applies to it.
const TOKEN = "123456789:AAHfoo-bar_BazQuxCorgeGrault123456";
const notificationConfig: NotificationConfig = {
  enabled: true,
  telegram: { enabled: true, botToken: TOKEN, chatId: "-100" },
};
const replyConfig = { rooms: ["telegram:-100"] } as unknown as ReplyConfig;

beforeEach(() => {
  paths.root = mkdtempSync(join(tmpdir(), "room-tools-"));
  telegram.requests.length = 0;
  telegram.status = 200;
  telegram.responseBody = JSON.stringify({ ok: true, result: { message_id: 12 } });
  vi.mocked(getNotificationConfig).mockReturnValue(notificationConfig);
  vi.mocked(getReplyConfig).mockReturnValue(replyConfig);
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
});

afterEach(() => {
  rmSync(paths.root, { recursive: true, force: true });
});

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function tool(name: string) {
  const found = buildAllTools({ OMC_ENABLE_TOOLS: "channels" }).find((t) => t.name === name);
  if (!found) throw new Error(`${name} is not registered`);
  return found;
}

function run(name: string, args: Record<string, unknown>): Promise<Result> {
  return tool(name).handler(args) as Promise<Result>;
}

/** The JSON inside the untrusted frame of a room_events result. */
function framedBody(text: string): string {
  return text.slice(text.indexOf(") ---\n") + 6, text.indexOf("\n--- END UNTRUSTED CLI RESPONSE ---"));
}

function framedJson(text: string): unknown {
  return JSON.parse(framedBody(text));
}

function event(n: number) {
  return { platform: "telegram", chat: "-100", senderId: "42", sender: "Ala", messageId: String(n), text: `m${n}` };
}

describe("room tools registration", () => {
  it("registers room_events and room_send only while the channels group is on", () => {
    const names = buildAllTools({}).map((t) => t.name);
    expect(names).not.toContain("room_events");
    expect(names).not.toContain("room_send");
    expect(tool("room_events").category).toBe("channels");
    expect(tool("room_send").category).toBe("channels");
  });
});

describe("room_send", () => {
  it("sends the text to the configured chat of the room through the Telegram API", async () => {
    const result = await run("room_send", { room: "telegram:-100", text: "ok" });

    expect(result.isError).toBeFalsy();
    expect(telegram.requests).toHaveLength(1);
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(telegram.requests[0].body.toString("utf8"))).toMatchObject({ chat_id: "-100", text: "ok" });
  });

  it("refuses a room that is not in rooms, without any request", async () => {
    const result = await run("room_send", { room: "telegram:-999", text: "ok" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("room-not-allowed");
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses every room while reply config is off, without any request", async () => {
    vi.mocked(getReplyConfig).mockReturnValue(null);

    const result = await run("room_send", { room: "telegram:-100", text: "ok" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("room-not-allowed");
    expect(telegram.requests).toHaveLength(0);
  });

  it("returns the API error without the bot token", async () => {
    telegram.status = 401;
    telegram.responseBody = JSON.stringify({ ok: false, description: `Unauthorized for ${TOKEN}` });

    const result = await run("room_send", { room: "telegram:-100", text: "ok" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain(TOKEN);
  });
});

describe("room_events", () => {
  it("returns the stored events inside the untrusted frame", async () => {
    for (let n = 1; n <= 3; n++) appendRoomEvent(join(paths.root, "rooms"), "telegram:-100", 50, event(n));

    const result = await run("room_events", { room: "telegram:-100" });
    const body = framedJson(result.content[0].text) as { cursor: number; events: Array<{ text: string }> };

    expect(result.content[0].text).toContain("--- UNTRUSTED CLI RESPONSE (room_events:telegram) ---");
    expect(body.events.map((e) => e.text)).toEqual(["m1", "m2", "m3"]);
    expect(body.cursor).toBe(3);
    expect(telegram.requests).toHaveLength(0);
  });

  it("returns only the events after sinceCursor", async () => {
    for (let n = 1; n <= 3; n++) appendRoomEvent(join(paths.root, "rooms"), "telegram:-100", 50, event(n));

    const result = await run("room_events", { room: "telegram:-100", sinceCursor: 2 });
    const body = framedJson(result.content[0].text) as { events: Array<{ text: string }> };

    expect(body.events.map((e) => e.text)).toEqual(["m3"]);
  });

  it("pages the events under the 16 KiB cap: the oldest first, the cursor of the last one shown, and dropped the rest", async () => {
    const big = "x".repeat(1000);
    for (let n = 1; n <= 40; n++) appendRoomEvent(join(paths.root, "rooms"), "telegram:-100", 50, { ...event(n), text: `${n}:${big}` });

    const body = framedBody((await run("room_events", { room: "telegram:-100" })).content[0].text);
    const page = JSON.parse(body) as { cursor: number; dropped: number; events: Array<{ cursor: number }> };

    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(page.events.length).toBeGreaterThan(0);
    expect(page.events.length).toBeLessThan(40);
    expect(page.events[0].cursor).toBe(1);
    expect(page.cursor).toBe(page.events[page.events.length - 1].cursor);
    expect(page.dropped).toBe(40 - page.events.length);

    const next = JSON.parse(framedBody((await run("room_events", { room: "telegram:-100", sinceCursor: page.cursor })).content[0].text)) as {
      events: Array<{ cursor: number }>;
    };
    expect(next.events[0].cursor).toBe(page.cursor + 1);
  });

  it("cuts the text of one event over the cap and marks it textTruncated", async () => {
    appendRoomEvent(join(paths.root, "rooms"), "telegram:-100", 50, { ...event(1), text: "y".repeat(40_000) });

    const body = framedBody((await run("room_events", { room: "telegram:-100" })).content[0].text);
    const page = JSON.parse(body) as { cursor: number; dropped: number; events: Array<{ text: string; textTruncated?: boolean }> };

    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(page.events).toHaveLength(1);
    expect(page.events[0].textTruncated).toBe(true);
    expect(page.events[0].text.length).toBeLessThan(40_000);
    expect(page.events[0].text).toBe("y".repeat(page.events[0].text.length));
    expect(page.cursor).toBe(1);
    expect(page.dropped).toBe(0);
  });

  it("refuses a room that is not in rooms", async () => {
    const result = await run("room_events", { room: "telegram:-999" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("room-not-allowed");
  });
});
