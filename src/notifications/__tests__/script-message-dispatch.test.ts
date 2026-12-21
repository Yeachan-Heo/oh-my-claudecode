import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationConfig, NotificationPayload } from "../types.js";

// One fake Telegram endpoint: every https.request is recorded with its path and the bytes written to it.
const telegram = vi.hoisted(() => ({
  requests: [] as Array<{ path: unknown; body: string }>,
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const record = { path: options.path, body: "" };
      telegram.requests.push(record);
      const req = new EventEmitter() as import("events").EventEmitter & {
        write(chunk: string): boolean;
        destroy(): void;
        end(): void;
      };
      req.write = (chunk: string) => {
        record.body += chunk;
        return true;
      };
      req.destroy = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter() as import("events").EventEmitter & Record<string, unknown>;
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

import { dispatchNotifications } from "../dispatcher.js";

const config: NotificationConfig = {
  enabled: true,
  telegram: { enabled: true, botToken: "123456:ABC", chatId: "-1001" },
  slack: { enabled: true, webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX" },
};

const payload: NotificationPayload = {
  event: "script-message",
  sessionId: "session-1",
  message: "build ok",
  timestamp: "2026-12-18T00:00:00.000Z",
};

describe("script-message dispatch", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    telegram.requests.length = 0;
    fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends only to the platforms named in the only list", async () => {
    const result = await dispatchNotifications(config, "script-message", payload, undefined, ["telegram"]);

    expect(telegram.requests).toHaveLength(1);
    expect(telegram.requests[0].path).toBe("/bot123456:ABC/sendMessage");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.results.map((r) => r.platform)).toEqual(["telegram"]);
  });

  it("sends to every enabled platform when no only list is given", async () => {
    const result = await dispatchNotifications(config, "script-message", payload);

    expect(telegram.requests).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.results.map((r) => r.platform).sort()).toEqual(["slack", "telegram"]);
  });

  it("sends nothing when the only list names no enabled platform", async () => {
    const result = await dispatchNotifications(config, "script-message", payload, undefined, ["discord"]);

    expect(telegram.requests).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ event: "script-message", results: [], anySuccess: false });
  });

  it("keeps a chat adapter out of an event that has notifications disabled", async () => {
    process.env.OMC_NTFY = "1";
    process.env.OMC_NTFY_TOPIC = "omc-topic";
    try {
      const disabled: NotificationConfig = { ...config, events: { "script-message": { enabled: false } } };
      const result = await dispatchNotifications(disabled, "script-message", payload, undefined, ["ntfy"]);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.results).toEqual([]);
    } finally {
      delete process.env.OMC_NTFY;
      delete process.env.OMC_NTFY_TOPIC;
    }
  });

  it("keeps Feishu out of a send limited to other platforms", async () => {
    const withFeishu: NotificationConfig = {
      ...config,
      feishu: { enabled: true, appId: "cli_test", appSecret: "secret", chatId: "oc_test" },
    };
    const result = await dispatchNotifications(withFeishu, "script-message", payload, undefined, ["telegram"]);

    expect(telegram.requests).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.results.map((r) => r.platform)).toEqual(["telegram"]);
  });
});
