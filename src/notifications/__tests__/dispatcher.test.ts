import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import type {
  DiscordNotificationConfig,
  DiscordBotNotificationConfig,
  TelegramNotificationConfig,
  SlackNotificationConfig,
  WebhookNotificationConfig,
  NotificationPayload,
  NotificationConfig,
  NotificationPlatform,
} from "../types.js";

// Mock https.request for Telegram tests
vi.mock("https", () => {
  const EventEmitter = require("events");
  return {
    request: vi.fn((opts: { createConnection?: (opts: unknown, callback: (error: Error | null) => void) => void }, callback: (res: unknown) => void) => {
      const req = new EventEmitter();
      req.write = vi.fn();
      req.emit = req.emit.bind(req);
      req.end = vi.fn(() => {
        if (typeof opts?.createConnection === "function") {
          opts.createConnection(opts, (error: Error | null) => {
            if (error) {
              req.emit("error", error);
              return;
            }
            const res = new EventEmitter();
            res.statusCode = 200;
            res.resume = vi.fn();
            callback(res);
            setImmediate(() => {
              const responseBody = JSON.stringify({
                ok: true,
                result: { message_id: 12345 },
              });
              res.emit("data", Buffer.from(responseBody));
              res.emit("end");
            });
          });
          return;
        }
        // Simulate successful response by default
        const res = new EventEmitter();
        res.statusCode = 200;
        res.resume = vi.fn();
        callback(res);
        // Emit response data with message_id
        setImmediate(() => {
          const responseBody = JSON.stringify({
            ok: true,
            result: { message_id: 12345 },
          });
          res.emit("data", Buffer.from(responseBody));
          res.emit("end");
        });
      });
      req.destroy = vi.fn();
      return req;
    }),
  };
});

vi.mock("net", () => {
  const EventEmitter = require("events");
  return {
    connect: vi.fn(() => {
      const socket = new EventEmitter();
      socket.write = vi.fn(() => {
        setImmediate(() => socket.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n")));
      });
      socket.destroy = vi.fn();
      setImmediate(() => socket.emit("connect"));
      return socket;
    }),
  };
});

vi.mock("tls", () => {
  const EventEmitter = require("events");
  return {
    connect: vi.fn((...args: unknown[]) => {
      const socket = new EventEmitter();
      socket.write = vi.fn();
      socket.destroy = vi.fn();
      const callback = args.find((arg) => typeof arg === "function") as (() => void) | undefined;
      setImmediate(() => {
        socket.emit("secureConnect");
        callback?.();
      });
      return socket;
    }),
  };
});

import {
  sendDiscord,
  sendDiscordBot,
  sendTelegram,
  sendSlack,
  sendSlackBot,
  sendWebhook,
  dispatchNotifications,
} from "../dispatcher.js";

describe("timeout constants invariant", () => {
  it("DISPATCH_TIMEOUT_MS >= SEND_TIMEOUT_MS in source", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const source = fs.readFileSync(
      path.join(import.meta.dirname, "..", "dispatcher.ts"),
      "utf-8",
    );
    const sendMatch = source.match(/SEND_TIMEOUT_MS\s*=\s*([\d_]+)/);
    const dispatchMatch = source.match(/DISPATCH_TIMEOUT_MS\s*=\s*([\d_]+)/);
    expect(sendMatch).not.toBeNull();
    expect(dispatchMatch).not.toBeNull();
    const sendTimeout = Number(sendMatch![1].replace(/_/g, ""));
    const dispatchTimeout = Number(dispatchMatch![1].replace(/_/g, ""));
    expect(dispatchTimeout).toBeGreaterThanOrEqual(sendTimeout);
  });
});

const basePayload: NotificationPayload = {
  event: "session-end",
  sessionId: "test-session-123",
  message: "Test notification message",
  timestamp: new Date().toISOString(),
};

describe("sendDiscord", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns not configured when disabled", async () => {
    const config: DiscordNotificationConfig = {
      enabled: false,
      webhookUrl: "https://discord.com/api/webhooks/test",
    };
    const result = await sendDiscord(config, basePayload);
    expect(result).toEqual({
      platform: "discord",
      success: false,
      error: "Not configured",
    });
  });

  it("returns not configured when webhookUrl is empty", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "",
    };
    const result = await sendDiscord(config, basePayload);
    expect(result).toEqual({
      platform: "discord",
      success: false,
      error: "Not configured",
    });
  });

  it("rejects non-discord webhook URL", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://evil.com/webhook",
    };
    const result = await sendDiscord(config, basePayload);
    expect(result).toEqual({
      platform: "discord",
      success: false,
      error: "Invalid webhook URL",
    });
  });

  it("rejects HTTP (non-HTTPS) webhook URL", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "http://discord.com/api/webhooks/test",
    };
    const result = await sendDiscord(config, basePayload);
    expect(result).toEqual({
      platform: "discord",
      success: false,
      error: "Invalid webhook URL",
    });
  });

  it("sends successfully with valid config", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
    };
    const result = await sendDiscord(config, basePayload);
    expect(result).toEqual({ platform: "discord", success: true });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("includes allowed_mentions with empty parse array in payload", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
    };
    await sendDiscord(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.allowed_mentions).toBeDefined();
    expect(body.allowed_mentions.parse).toEqual([]);
  });

  it("includes user in allowed_mentions when mention is a user", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      mention: "<@12345678901234567>",
    };
    await sendDiscord(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.allowed_mentions.users).toEqual(["12345678901234567"]);
    expect(body.content).toContain("<@12345678901234567>");
  });

  it("includes role in allowed_mentions when mention is a role", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      mention: "<@&12345678901234567>",
    };
    await sendDiscord(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.allowed_mentions.roles).toEqual(["12345678901234567"]);
  });

  it("drops an invalid mention passed directly to sendDiscord instead of prefixing it", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      mention: "A".repeat(2000),
    };
    await sendDiscord(config, { ...basePayload, message: "hello world" });
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).not.toContain("AAAA");
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.allowed_mentions.users).toBeUndefined();
  });

  it("truncates message to 2000 chars when no mention", async () => {
    const longMessage = "A".repeat(2500);
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
    };
    await sendDiscord(config, { ...basePayload, message: longMessage });
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.content.endsWith("\u2026")).toBe(true);
  });

  it("truncates message body to fit mention + content within 2000 chars", async () => {
    const mention = "<@12345678901234567>";
    const longMessage = "B".repeat(2500);
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      mention,
    };
    await sendDiscord(config, { ...basePayload, message: longMessage });
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.content.startsWith(mention)).toBe(true);
  });

  it("sends legacy tags on a session-end message: content and allowed_mentions", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      tagList: ["@here", "role:1", "2"],
    };
    await sendDiscord(config, { ...basePayload, event: "session-end", message: "done" });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    expect(body.content).toBe("@here <@&1> <@2>\ndone");
    expect(body.allowed_mentions).toEqual({ parse: ["everyone"], users: ["2"], roles: ["1"] });
  });

  it("sends a session-idle message without the legacy tags", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      tagList: ["@here", "role:1", "2"],
    };
    await sendDiscord(config, { ...basePayload, event: "session-idle", message: "done" });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    expect(body.content).toBe("done");
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  it("includes username when configured", async () => {
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      username: "OMC Bot",
    };
    await sendDiscord(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.username).toBe("OMC Bot");
  });

  it("returns error on HTTP failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 403, headers: new Headers(), text: async () => "" }),
    );
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
    };
    const result = await sendDiscord(config, basePayload);
    expect(result).toEqual({
      platform: "discord",
      success: false,
      error: "HTTP 403",
      refusal: "chat",
    });
  });

  it("returns error on fetch exception", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("Network failure")),
    );
    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
    };
    const result = await sendDiscord(config, basePayload);
    expect(result).toMatchObject({
      platform: "discord",
      success: false,
      error: "Network failure",
    });
  });
});

describe("sendDiscordBot", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "1234567890" }),
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns not enabled when disabled", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: false,
      botToken: "token",
      channelId: "123",
    };
    const result = await sendDiscordBot(config, basePayload);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Not enabled");
  });

  it("returns error when botToken is missing", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      channelId: "123",
    };
    const result = await sendDiscordBot(config, basePayload);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Missing botToken or channelId");
  });

  it("returns error when channelId is missing", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "token",
    };
    const result = await sendDiscordBot(config, basePayload);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Missing botToken or channelId");
  });

  it("sends successfully with valid config", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
    };
    const result = await sendDiscordBot(config, basePayload);
    expect(result).toEqual({
      platform: "discord-bot",
      success: true,
      messageId: "1234567890",
    });
    expect(fetch).toHaveBeenCalledOnce();
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe(
      "https://discord.com/api/v10/channels/999888777/messages",
    );
    expect((call[1]!.headers as Record<string, string>).Authorization).toBe(
      "Bot test-bot-token",
    );
  });

  it("includes allowed_mentions in bot API payload", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
      mention: "<@12345678901234567>",
    };
    await sendDiscordBot(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.allowed_mentions).toBeDefined();
    expect(body.allowed_mentions.parse).toEqual([]);
    expect(body.allowed_mentions.users).toEqual(["12345678901234567"]);
  });

  it("returns success with messageId when response JSON is valid", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "9876543210" }),
      }),
    );

    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
    };
    const result = await sendDiscordBot(config, basePayload);
    expect(result.success).toBe(true);
    expect(result.messageId).toBe("9876543210");
  });

  it("returns success without messageId when response JSON parse fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("Invalid JSON");
        },
      }),
    );

    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
    };
    const result = await sendDiscordBot(config, basePayload);
    expect(result.success).toBe(true);
    expect(result.messageId).toBeUndefined();
  });
});

// The task label that the dispatcher puts in front of a message: the test sets it, the store is not read.
const taskLabel = vi.hoisted(() => ({ value: "" }));
vi.mock("../chat-tasks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat-tasks.js")>()),
  taskSourceLabel: () => taskLabel.value,
}));

describe("sendTelegram", () => {
  beforeEach(() => {
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    taskLabel.value = "";
  });

  it("returns not configured when disabled", async () => {
    const config: TelegramNotificationConfig = {
      enabled: false,
      botToken: "123:abc",
      chatId: "999",
    };
    const result = await sendTelegram(config, basePayload);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Not configured");
  });

  it("returns not configured when botToken is empty", async () => {
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "",
      chatId: "999",
    };
    const result = await sendTelegram(config, basePayload);
    expect(result.success).toBe(false);
  });

  it("rejects invalid bot token format", async () => {
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "invalid-token",
      chatId: "999",
    };
    const result = await sendTelegram(config, basePayload);
    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "Invalid bot token format",
    });
  });

  it("sends successfully with valid config", async () => {
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    const result = await sendTelegram(config, basePayload);
    expect(result).toEqual({
      platform: "telegram",
      success: true,
      messageId: "12345",
      lastText: "Test notification message",
    });
  });

  it.each<["Markdown" | "HTML", string]>([
    ["Markdown", "\\[fix\\_auth] Test notification message"],
    ["HTML", "[fix_auth] Test notification message"],
  ])("escapes a task label with an underscore for parse mode %s", async (parseMode, expected) => {
    vi.stubEnv("OMC_CHAT_SESSIONS", "1");
    taskLabel.value = "[fix_auth] ";
    const { request } = await import("https");
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
      parseMode,
    };
    await sendTelegram(config, basePayload);
    const req = vi.mocked(request).mock.results.at(-1)!.value as unknown as { write: { mock: { calls: string[][] } } };
    expect(JSON.parse(req.write.mock.calls[0][0]).text).toBe(expected);
  });

  it("uses httpsRequest with family:4 for IPv4", async () => {
    const { request } = await import("https");
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    await sendTelegram(config, basePayload);

    expect(request).toHaveBeenCalled();
    const callArgs = vi.mocked(request).mock.calls[0][0];
    expect(callArgs).toHaveProperty("family", 4);
  });

  it("adds createConnection when HTTPS_PROXY is configured", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    const { request } = await import("https");
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    await sendTelegram(config, basePayload);

    const callArgs = vi
      .mocked(request)
      .mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
    expect(callArgs).toHaveProperty("createConnection");
    expect(callArgs).not.toHaveProperty("agent");
  });

  it("falls back to HTTP_PROXY when HTTPS_PROXY is unset", async () => {
    vi.stubEnv("HTTP_PROXY", "http://proxy.example:3128");
    const { request } = await import("https");
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    await sendTelegram(config, basePayload);

    const callArgs = vi
      .mocked(request)
      .mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
    expect(callArgs).toHaveProperty("createConnection");
  });

  it("bypasses proxy when NO_PROXY matches api.telegram.org", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    vi.stubEnv("NO_PROXY", "localhost,api.telegram.org");
    const { request } = await import("https");
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    await sendTelegram(config, basePayload);

    const callArgs = vi
      .mocked(request)
      .mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty("createConnection");
    expect(callArgs).not.toHaveProperty("agent");
  });

  it.each([
    ["api.telegram.org:80", false],
    ["telegram.org:80", false],
    [".telegram.org:443", true],
    ["api.telegram.org:443", true],
    ["api.telegram.org", true],
    ["unrelated.example:443", false],
    ["http://api.telegram.org", true],
    ["http://api.telegram.org:80", false],
    ["https://api.telegram.org:443", true],
    ["https://api.telegram.org:8443", false],
    ["https://api.telegram.org", true],
    ["http://api.telegram.org/path", true],
    ["https://api.telegram.org/path:80", true],
    ["http://api.telegram.org:80/path", false],
    ["https://api.telegram.org:443/path", true],
    ["http://" + "fixture:80@" + "api.telegram.org", true],
    ["http://" + "fixture:80@" + "api.telegram.org:80", false],
    ["http://api.telegram.org?value=:80", true],
    [String.raw`http://api.telegram.org:80\path`, false],
    [String.raw`http://api.telegram.org\path:80`, true],
    [String.raw`https://api.telegram.org:443\path`, true],
  ])("honors the NO_PROXY port in %s", async (entry, bypass) => {
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    vi.stubEnv("NO_PROXY", entry);
    const { request } = await import("https");
    const result = await sendTelegram({
      enabled: true, botToken: "123456:ABCdef", chatId: "999",
    }, basePayload);
    expect(result.success).toBe(true);
    const options = vi.mocked(request).mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
    expect("createConnection" in options).toBe(!bypass);
  });

  it("bypasses proxy when NO_PROXY matches parent domain", async () => {
    vi.stubEnv("https_proxy", "http://proxy.example:8080");
    vi.stubEnv("no_proxy", ".telegram.org");
    const { request } = await import("https");
    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    await sendTelegram(config, basePayload);

    const callArgs = vi
      .mocked(request)
      .mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty("createConnection");
  });

  it("fails promptly when proxy accepts CONNECT but never responds", async () => {
    vi.useFakeTimers();
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    const { connect } = await import("net");
    const EventEmitter = require("events");
    const stalledSocket = new EventEmitter();
    stalledSocket.write = vi.fn();
    stalledSocket.destroy = vi.fn();
    vi.mocked(connect).mockImplementationOnce(() => {
      setImmediate(() => stalledSocket.emit("connect"));
      return stalledSocket as ReturnType<typeof connect>;
    });

    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    const resultPromise = sendTelegram(config, basePayload);

    await vi.advanceTimersByTimeAsync(10_000);
    const result = await resultPromise;

    expect(result).toMatchObject({
      platform: "telegram",
      success: false,
      error: "Proxy CONNECT timeout",
    });
    expect(stalledSocket.destroy).toHaveBeenCalledOnce();
  });

  it("keeps proxy credentials literal when they contain a bare percent sign", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://user:p%ss@proxy.example:8080");
    const { connect } = await import("net");
    const EventEmitter = require("events");
    const proxySocket = new EventEmitter();
    proxySocket.write = vi.fn(() => {
      setImmediate(() => proxySocket.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n")));
    });
    proxySocket.destroy = vi.fn();
    vi.mocked(connect).mockImplementationOnce(() => {
      setImmediate(() => proxySocket.emit("connect"));
      return proxySocket as ReturnType<typeof connect>;
    });

    const result = await sendTelegram({
      enabled: true, botToken: "123456:ABCdef", chatId: "999",
    }, basePayload);

    expect(result.success).toBe(true);
    expect(proxySocket.write).toHaveBeenCalledWith(
      expect.stringContaining(`Proxy-Authorization: Basic ${Buffer.from("user:p%ss").toString("base64")}`),
    );
  });

  it("passes an IPv6 proxy host to net.connect without brackets", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://[::1]:8080");
    const { connect } = await import("net");
    const result = await sendTelegram({
      enabled: true, botToken: "123456:ABCdef", chatId: "999",
    }, basePayload);

    expect(result.success).toBe(true);
    const options = vi.mocked(connect).mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
    expect(options).toMatchObject({ host: "::1", port: 8080 });
  });

  it("forwards the Retry-After header to the retry hint on a plain-text 503", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");

    vi.mocked(request).mockImplementationOnce((...args: any[]) => {
      const callback = args[args.length - 1] as (res: unknown) => void;
      const req = new EventEmitter();
      (req as any).write = vi.fn();
      (req as any).end = vi.fn(() => {
        const res = new EventEmitter();
        (res as any).statusCode = 503;
        (res as any).headers = { "retry-after": "7" };
        callback(res);
        setImmediate(() => {
          res.emit("data", Buffer.from("Service Unavailable"));
          res.emit("end");
        });
      });
      (req as any).destroy = vi.fn();
      return req as any;
    });

    const result = await sendTelegram(
      { enabled: true, botToken: "123456:ABCdef", chatId: "999" },
      basePayload,
    );

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 503",
      retry: { delivered: "no", afterMs: 7000 },
    });
  });

  it("keeps the 429 status and Retry-After when the response body stalls until the timeout", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");

    vi.mocked(request).mockImplementationOnce((...args: any[]) => {
      const callback = args[args.length - 1] as (res: unknown) => void;
      const req = new EventEmitter();
      (req as any).write = vi.fn();
      (req as any).end = vi.fn(() => {
        const res = new EventEmitter();
        (res as any).statusCode = 429;
        (res as any).headers = { "retry-after": "7" };
        callback(res);
        req.emit("timeout");
      });
      (req as any).destroy = vi.fn();
      return req as any;
    });

    const result = await sendTelegram(
      { enabled: true, botToken: "123456:ABCdef", chatId: "999" },
      basePayload,
    );

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 429",
      retry: { delivered: "no", afterMs: 7000 },
    });
  });

  // The next https request answers with `status` and `headers`; `finish` then drives the response events. Returns the request.
  async function answerNextRequest(
    status: number,
    headers: Record<string, string>,
    finish: (res: EventEmitter & { complete: boolean }) => void,
  ) {
    const { request } = await import("https");
    const req = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn(), end: vi.fn() });
    vi.mocked(request).mockImplementationOnce((...args: any[]) => {
      const callback = args[args.length - 1] as (res: unknown) => void;
      req.end.mockImplementation(() => {
        const res = Object.assign(new EventEmitter(), { statusCode: status, headers, complete: false });
        callback(res);
        finish(res);
      });
      return req as any;
    });
    return req;
  }

  it.each(["aborted", "error", "close"])(
    "resolves a 200 answer that emits %s before its body ends as an unknown outcome and destroys the request",
    async (event) => {
      const req = await answerNextRequest(200, {}, (res) => {
        if (event === "error") res.emit("error", new Error("aborted"));
        else res.emit(event);
      });

      const result = await sendTelegram({ enabled: true, botToken: "123456:ABCdef", chatId: "999" }, basePayload);

      expect(result).toEqual({ platform: "telegram", success: false, error: "Response aborted", retry: { delivered: "unknown" } });
      expect(req.destroy).toHaveBeenCalledOnce();
    },
  );

  it("treats a 2xx response closed before end as unknown even when its data chunk looks like a full answer", async () => {
    const req = await answerNextRequest(200, {}, (res) => {
      res.emit("data", Buffer.from(JSON.stringify({ ok: true, result: { message_id: 4242 } })));
      res.emit("close");
    });

    const result = await sendTelegram({ enabled: true, botToken: "123456:ABCdef", chatId: "999" }, basePayload);

    expect(result).toEqual({ platform: "telegram", success: false, error: "Response aborted", retry: { delivered: "unknown" } });
    expect(req.destroy).toHaveBeenCalledOnce();
  });

  it.each(["aborted", "error", "close"])(
    "keeps the 429 status and Retry-After when the response emits %s before its body ends",
    async (event) => {
      const req = await answerNextRequest(429, { "retry-after": "7" }, (res) => {
        if (event === "error") res.emit("error", new Error("aborted"));
        else res.emit(event);
      });

      const result = await sendTelegram({ enabled: true, botToken: "123456:ABCdef", chatId: "999" }, basePayload);

      expect(result).toEqual({
        platform: "telegram",
        success: false,
        error: "HTTP 429",
        retry: { delivered: "no", afterMs: 7000 },
      });
      expect(req.destroy).toHaveBeenCalledOnce();
    },
  );

  it("keeps a 503 status and Retry-After when the response body is cut off mid-stream", async () => {
    const req = await answerNextRequest(503, { "retry-after": "3" }, (res) => {
      res.emit("data", Buffer.from("Service Unavailable"));
      res.emit("aborted");
    });

    const result = await sendTelegram({ enabled: true, botToken: "123456:ABCdef", chatId: "999" }, basePayload);

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 503",
      retry: { delivered: "no", afterMs: 3000 },
    });
    expect(req.destroy).toHaveBeenCalledOnce();
  });

  it("keeps Telegram's retry_after from a buffered 429 body when the response is interrupted", async () => {
    const req = await answerNextRequest(429, {}, (res) => {
      res.emit("data", Buffer.from(JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 12 } })));
      res.emit("aborted");
    });

    const result = await sendTelegram({ enabled: true, botToken: "123456:ABCdef", chatId: "999" }, basePayload);

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 429",
      retry: { delivered: "no", afterMs: 12000 },
    });
    expect(req.destroy).toHaveBeenCalledOnce();
  });

  it("keeps a complete answer successful when the response closes after its end", async () => {
    const req = await answerNextRequest(200, {}, (res) => {
      res.complete = true;
      res.emit("data", Buffer.from(JSON.stringify({ ok: true, result: { message_id: 4242 } })));
      res.emit("end");
      res.emit("close");
    });

    const result = await sendTelegram({ enabled: true, botToken: "123456:ABCdef", chatId: "999" }, basePayload);

    expect(result).toEqual({ platform: "telegram", success: true, messageId: "4242", lastText: "Test notification message" });
    expect(req.destroy).not.toHaveBeenCalled();
  });

  it("handles response parse failure gracefully", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");

    // Mock request to return invalid JSON
    vi.mocked(request).mockImplementationOnce((...args: any[]) => {
      const callback = args[args.length - 1] as (res: unknown) => void;
      const req = new EventEmitter();
      (req as any).write = vi.fn();
      (req as any).end = vi.fn(() => {
        const res = new EventEmitter();
        (res as any).statusCode = 200;
        callback(res);
        setImmediate(() => {
          res.emit("data", Buffer.from("invalid json"));
          res.emit("end");
        });
      });
      (req as any).destroy = vi.fn();
      return req as any;
    });

    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    const result = await sendTelegram(config, basePayload);

    // Should still succeed, just without messageId
    expect(result.success).toBe(true);
    expect(result.messageId).toBeUndefined();
  });

  it("collects response chunks using data/end events", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");

    // Verify that chunk collection pattern is used (not res.resume())
    let dataHandlerRegistered = false;
    let endHandlerRegistered = false;

    vi.mocked(request).mockImplementationOnce((...args: any[]) => {
      const callback = args[args.length - 1] as (res: unknown) => void;
      const req = new EventEmitter();
      (req as any).write = vi.fn();
      (req as any).end = vi.fn(() => {
        const res = new EventEmitter();
        (res as any).statusCode = 200;

        // Override on() to detect handler registration
        const originalOn = res.on.bind(res);
        (res as any).on = (
          event: string,
          handler: (...args: unknown[]) => unknown,
        ) => {
          if (event === "data") dataHandlerRegistered = true;
          if (event === "end") endHandlerRegistered = true;
          return originalOn(event, handler);
        };

        callback(res);
        setImmediate(() => {
          const responseBody = JSON.stringify({
            ok: true,
            result: { message_id: 99999 },
          });
          res.emit("data", Buffer.from(responseBody));
          res.emit("end");
        });
      });
      req.destroy = vi.fn();
      return req;
    });

    const config: TelegramNotificationConfig = {
      enabled: true,
      botToken: "123456:ABCdef",
      chatId: "999",
    };
    await sendTelegram(config, basePayload);

    expect(dataHandlerRegistered).toBe(true);
    expect(endHandlerRegistered).toBe(true);
  });
});

describe("sendTelegram parse failures", () => {
  it("retries once without parse_mode when Telegram cannot parse the Markdown text, so an unpaired underscore still reaches the user", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");
    const sent: Array<Record<string, unknown>> = [];
    const answer = (status: number, body: unknown) => {
      vi.mocked(request).mockImplementationOnce((...args: any[]) => {
        const callback = args[args.length - 1] as (res: unknown) => void;
        const req = new EventEmitter();
        (req as any).write = vi.fn((chunk: string | Buffer) => {
          sent.push(JSON.parse(String(chunk)));
        });
        (req as any).end = vi.fn(() => {
          const res = new EventEmitter();
          (res as any).statusCode = status;
          callback(res);
          setImmediate(() => {
            res.emit("data", Buffer.from(JSON.stringify(body)));
            res.emit("end");
          });
        });
        (req as any).destroy = vi.fn();
        return req as any;
      });
    };
    answer(400, { ok: false, description: "Bad Request: can't parse entities: Can't find end of the entity" });
    answer(200, { ok: true, result: { message_id: 7 } });

    const result = await sendTelegram(
      { enabled: true, botToken: "123456:ABCdef", chatId: "999" },
      { ...basePayload, message: "CI red on feature_x_" },
    );

    expect(result).toMatchObject({ platform: "telegram", success: true, messageId: "7" });
    expect(sent).toHaveLength(2);
    expect(sent[0].parse_mode).toBe("Markdown");
    expect(sent[1]).not.toHaveProperty("parse_mode");
    expect(sent[1].text).toBe("CI red on feature_x_");
  });

  it("does not retry a Telegram 400 that is not a parse failure", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");
    let calls = 0;
    vi.mocked(request).mockImplementationOnce((...args: any[]) => {
      const callback = args[args.length - 1] as (res: unknown) => void;
      const req = new EventEmitter();
      (req as any).write = vi.fn(() => { calls++; });
      (req as any).end = vi.fn(() => {
        const res = new EventEmitter();
        (res as any).statusCode = 400;
        callback(res);
        setImmediate(() => {
          res.emit("data", Buffer.from(JSON.stringify({ ok: false, description: "Bad Request: chat not found" })));
          res.emit("end");
        });
      });
      (req as any).destroy = vi.fn();
      return req as any;
    });

    const result = await sendTelegram({ enabled: true, botToken: "123456:ABCdef", chatId: "999" }, basePayload);

    expect(result).toEqual({ platform: "telegram", success: false, error: "HTTP 400", refusal: "part" });
    expect(calls).toBe(1);
  });

  it("shares one SEND_TIMEOUT_MS deadline across the Markdown refusal and its plain-text retry", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");
    const timeouts: Array<number | undefined> = [];
    const nowSpy = vi.spyOn(Date, "now");
    let clock = 1_000_000;
    nowSpy.mockImplementation(() => clock);
    const answer = (status: number, body: unknown) => {
      vi.mocked(request).mockImplementationOnce((...args: any[]) => {
        timeouts.push((args[0] as { timeout?: number }).timeout);
        const callback = args[args.length - 1] as (res: unknown) => void;
        const req = new EventEmitter();
        (req as any).write = vi.fn();
        (req as any).end = vi.fn(() => {
          const res = new EventEmitter();
          (res as any).statusCode = status;
          callback(res);
          setImmediate(() => {
            res.emit("data", Buffer.from(JSON.stringify(body)));
            res.emit("end");
          });
        });
        (req as any).destroy = vi.fn();
        return req as any;
      });
    };
    answer(400, { ok: false, description: "Bad Request: can't parse entities: Can't find end of the entity" });
    answer(200, { ok: true, result: { message_id: 7 } });
    try {
      const pending = sendTelegram(
        { enabled: true, botToken: "123456:ABCdef", chatId: "999" },
        { ...basePayload, message: "CI red on feature_x_" },
      );
      clock += 9_000;
      const result = await pending;
      expect(result).toMatchObject({ platform: "telegram", success: true, messageId: "7" });
      expect(timeouts).toHaveLength(2);
      expect(timeouts[0]).toBe(10_000);
      expect(timeouts[1]).toBeLessThanOrEqual(1_000);
      expect(timeouts[1]).toBeGreaterThan(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("makes no second request when the deadline passed before the plain-text retry, and marks the message as not delivered", async () => {
    const { request } = await import("https");
    const EventEmitter = require("events");
    const timeouts: Array<number | undefined> = [];
    const nowSpy = vi.spyOn(Date, "now");
    let clock = 1_000_000;
    nowSpy.mockImplementation(() => clock);
    const answer = (status: number, body: unknown) => {
      vi.mocked(request).mockImplementationOnce((...args: any[]) => {
        timeouts.push((args[0] as { timeout?: number }).timeout);
        const callback = args[args.length - 1] as (res: unknown) => void;
        const req = new EventEmitter();
        (req as any).write = vi.fn();
        (req as any).end = vi.fn(() => {
          const res = new EventEmitter();
          (res as any).statusCode = status;
          callback(res);
          setImmediate(() => {
            res.emit("data", Buffer.from(JSON.stringify(body)));
            res.emit("end");
          });
        });
        (req as any).destroy = vi.fn();
        return req as any;
      });
    };
    answer(400, { ok: false, description: "Bad Request: can't parse entities: Can't find end of the entity" });
    try {
      const pending = sendTelegram(
        { enabled: true, botToken: "123456:ABCdef", chatId: "999" },
        { ...basePayload, message: "CI red on feature_x_" },
      );
      clock += 10_000;
      const result = await pending;
      expect(result).toEqual({ platform: "telegram", success: false, error: "Request timeout", retry: { delivered: "no" } });
      expect(timeouts).toEqual([10_000]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("sendTelegram retry hint by connection state", () => {
  beforeEach(() => {
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    vi.stubEnv("OMC_CHANNEL_MEDIA", "");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // The https request reports its socket, then fails. A reused socket is already connected, so the message may have left.
  it.each([
    ["error", "before secureConnect", "no"],
    ["timeout", "before secureConnect", "no"],
    ["error", "after secureConnect", "unknown"],
    ["timeout", "after secureConnect", "unknown"],
    ["error", "on a reused socket", "unknown"],
    ["timeout", "on a reused socket", "unknown"],
  ] as const)("%s %s gives retry.delivered %s", async (kind, moment, delivered) => {
    const { request } = await import("https");
    vi.mocked(request).mockImplementationOnce(() => {
      const req = new EventEmitter();
      Object.assign(req, {
        write: vi.fn(),
        destroy: vi.fn(),
        end: vi.fn(() => {
          const socket = Object.assign(new EventEmitter(), { connecting: moment !== "on a reused socket" });
          req.emit("socket", socket);
          if (moment === "after secureConnect") socket.emit("secureConnect");
          if (kind === "error") req.emit("error", new Error("socket hang up"));
          else req.emit("timeout");
        }),
      });
      return req as any;
    });

    const result = await sendTelegram(
      { enabled: true, botToken: "123456:ABCdef", chatId: "999" },
      basePayload,
    );

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: kind === "error" ? "socket hang up" : "Request timeout",
      retry: { delivered },
    });
  });
});

describe("sendSlack", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns not configured when disabled", async () => {
    const config: SlackNotificationConfig = {
      enabled: false,
      webhookUrl: "https://hooks.slack.com/services/test",
    };
    const result = await sendSlack(config, basePayload);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Not configured");
  });

  it("rejects non-slack webhook URL", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://evil.com/webhook",
    };
    const result = await sendSlack(config, basePayload);
    expect(result).toEqual({
      platform: "slack",
      success: false,
      error: "Invalid webhook URL",
    });
  });

  it("sends successfully with valid config", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
    };
    const result = await sendSlack(config, basePayload);
    expect(result).toEqual({ platform: "slack", success: true });
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toBe(basePayload.message);
  });

  it("includes channel and username when configured", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      channel: "#alerts",
      username: "OMC",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBe("#alerts");
    expect(body.username).toBe("OMC");
  });

  it("prepends user mention to message text", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      mention: "<@U1234567890>",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toContain("<@U1234567890>");
    expect(body.text).toMatch(/^<@U1234567890>\n/);
  });

  it("prepends channel mention to message text", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      mention: "<!channel>",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toMatch(/^<!channel>\n/);
  });

  it("prepends here mention to message text", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      mention: "<!here>",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toMatch(/^<!here>\n/);
  });

  it("prepends subteam mention to message text", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      mention: "<!subteam^S1234567890>",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toMatch(/^<!subteam\^S1234567890>\n/);
  });

  it("sends text without mention prefix when mention is undefined", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toBe(basePayload.message);
  });

  it("returns not configured when webhookUrl is empty", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "",
    };
    const result = await sendSlack(config, basePayload);
    expect(result).toEqual({
      platform: "slack",
      success: false,
      error: "Not configured",
    });
  });

  it("rejects HTTP (non-HTTPS) webhook URL", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "http://hooks.slack.com/services/T00/B00/xxx",
    };
    const result = await sendSlack(config, basePayload);
    expect(result).toEqual({
      platform: "slack",
      success: false,
      error: "Invalid webhook URL",
    });
  });

  it("returns error on HTTP failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 403, headers: new Headers(), text: async () => "" }),
    );
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
    };
    const result = await sendSlack(config, basePayload);
    expect(result).toEqual({
      platform: "slack",
      success: false,
      error: "HTTP 403",
      refusal: "chat",
    });
  });

  it("returns error on fetch exception", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("Network failure")),
    );
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
    };
    const result = await sendSlack(config, basePayload);
    expect(result).toMatchObject({
      platform: "slack",
      success: false,
      error: "Network failure",
    });
  });
});

describe("sendSlackBot ambiguous 2xx replies", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([null, {}, { ok: "yes" }])("marks a 200 reply with an empty or invalid ok (%j) as possibly delivered", async (body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => body,
      }),
    );

    const result = await sendSlackBot({ enabled: true, botToken: "xoxb-test", channelId: "C1" }, basePayload);

    expect(result).toEqual({
      platform: "slack-bot",
      success: false,
      error: "Slack API error",
      retry: { delivered: "unknown" },
    });
  });

  it.each([
    ["ratelimited", { "Retry-After": "7" }, { delivered: "no", afterMs: 7000 }],
    ["invalid_auth", {}, { delivered: "no", refusedKey: true }],
    ["internal_error", {}, { delivered: "unknown" }],
    ["channel_not_found", { "Retry-After": "7" }, undefined],
  ])("passes on the retry hint of a 200 reply that refuses with %s", async (error, headers, retry) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(headers as Record<string, string>),
        json: async () => ({ ok: false, error }),
      }),
    );

    const result = await sendSlackBot({ enabled: true, botToken: "xoxb-test", channelId: "C1" }, basePayload);

    // Without a retry hint the only row is channel_not_found, which refuses the whole chat.
    expect(result).toStrictEqual({ platform: "slack-bot", success: false, error, ...(retry ? { retry } : { refusal: "chat" }) });
  });
});

describe("split message parts a failed series returns", () => {
  // The token sits in the last part, so it is in the parts the queue keeps after the second part fails.
  const TOKEN_TEXT = `xoxb-${"1".repeat(40)}`;
  const message = `${"a".repeat(1900)}\n${"b".repeat(1900)}\n${"c".repeat(1900)} ${TOKEN_TEXT}`;
  const reply = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => JSON.stringify(body),
    json: async () => body,
  });

  beforeEach(() => {
    vi.stubEnv("OMC_CHANNEL_MEDIA", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each<[string, () => Promise<unknown>, unknown]>([
    [
      "discord-bot",
      () => sendDiscordBot({ enabled: true, botToken: "test-token", channelId: "123" }, { ...basePayload, message }),
      reply(200, { id: "1" }),
    ],
    [
      "slack-bot",
      () => sendSlackBot({ enabled: true, botToken: "xoxb-test", channelId: "C1", textChunkLimit: 2000 }, { ...basePayload, message }),
      reply(200, { ok: true, ts: "1" }),
    ],
  ])("returns the parts of a failed %s series with the token masked", async (_platform, send, first) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(first).mockResolvedValue(reply(500, {})));

    const result = (await send()) as { retry?: { delivered: string; uncertain?: string; unsent?: string[] } };

    expect(result.retry?.delivered).toBe("unknown");
    expect(result.retry?.uncertain).toContain("bbbb");
    expect(result.retry?.unsent?.join("\n")).toContain("xoxb-****");
    expect(JSON.stringify(result.retry)).not.toContain("1".repeat(40));
  });

  it("keeps the parts after a refused part as unsent, without the refused part, and does not send the sent part again", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(200, { ok: true, ts: "1" }))
      .mockResolvedValueOnce(reply(200, { ok: false, error: "msg_too_long" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = (await sendSlackBot(
      { enabled: true, botToken: "xoxb-test", channelId: "C1", textChunkLimit: 2000 },
      { ...basePayload, message },
    )) as { refusal?: string; retry?: { delivered: string; uncertain?: string; unsent?: string[] } };

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.refusal).toBe("part");
    expect(result.retry?.delivered).toBe("no");
    expect(result.retry?.uncertain).toBeUndefined();
    expect(result.retry?.unsent).toHaveLength(1);
    expect(result.retry?.unsent?.[0]).toContain("cccc");
    expect(result.retry?.unsent?.[0]).not.toContain("bbbb");
    expect(result.retry?.unsent?.[0]).not.toContain("aaaa");
    expect(result.retry?.unsent?.[0]).toContain("xoxb-****");
  });

  it("marks a part refused with HTTP 400 as refused for that part only, and keeps the parts after it as the retry hint", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(200, { id: "1" }))
      .mockResolvedValueOnce(reply(400, { code: 50035, message: "Invalid Form Body" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = (await sendDiscordBot(
      { enabled: true, botToken: "test-token", channelId: "123" },
      { ...basePayload, message },
    )) as { success: boolean; error?: string; refusal?: string; messageIds?: string[]; retry?: { delivered: string; unsent?: string[] } };

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ platform: "discord-bot", success: false, error: "HTTP 400", refusal: "part", messageIds: ["1"] });
    expect(result.retry).toEqual({ delivered: "no", unsent: [expect.stringContaining("cccc")] });
    expect(result.retry?.unsent?.[0]).not.toContain("bbbb");
  });

  it("ends the series when the chat refuses the whole chat, with no unsent part", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(200, { ok: true, ts: "1" }))
      .mockResolvedValueOnce(reply(200, { ok: false, error: "channel_not_found" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = (await sendSlackBot(
      { enabled: true, botToken: "xoxb-test", channelId: "C1", textChunkLimit: 2000 },
      { ...basePayload, message },
    )) as { retry?: unknown };

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.retry).toBeUndefined();
  });
});

const fetchSenders: Array<[NotificationPlatform, () => Promise<unknown>]> = [
  ["discord", () => sendDiscord({ enabled: true, webhookUrl: "https://discord.com/api/webhooks/123/abc" }, basePayload)],
  ["discord-bot", () => sendDiscordBot({ enabled: true, botToken: "test-token", channelId: "123" }, basePayload)],
  ["slack", () => sendSlack({ enabled: true, webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx" }, basePayload)],
  ["slack-bot", () => sendSlackBot({ enabled: true, botToken: "xoxb-test", channelId: "C1" }, basePayload)],
];

describe("retry hint of a non-2xx reply", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const senders = fetchSenders;
  const text = (body: string) => async () => body;
  const unreadable = async (): Promise<string> => {
    throw new Error("body read failed");
  };

  describe.each(senders)("%s", (platform, send) => {
    it.each([
      ["429 with a Retry-After header", 429, { "Retry-After": "7" }, text(""), { delivered: "no", afterMs: 7000 }],
      ["429 with a wait in the body", 429, { "Retry-After": "7" }, text('{"retry_after":1.5}'), { delivered: "no", afterMs: 1500 }],
      ["401", 401, {}, text(""), { delivered: "no", refusedKey: true }],
      ["500", 500, {}, text(""), { delivered: "unknown" }],
      ["429 whose body cannot be read", 429, { "Retry-After": "7" }, unreadable, { delivered: "no", afterMs: 7000 }],
      ["502 whose body cannot be read", 502, {}, unreadable, { delivered: "unknown" }],
      ["403", 403, { "Retry-After": "7" }, text(""), undefined],
    ])("reports %s", async (_name, status, headers, body, retry) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({ ok: false, status, headers: new Headers(headers as Record<string, string>), text: body }),
      );

      // Without a retry hint the only row is 403, which refuses the whole chat.
      expect(await send()).toStrictEqual({ platform, success: false, error: `HTTP ${status}`, ...(retry ? { retry } : { refusal: "chat" }) });
    });
  });
});

describe("network retry hint of a rejected fetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const fetchFailure = (cause: Record<string, unknown>): Error => Object.assign(new TypeError("fetch failed"), { cause });
  const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");

  describe.each(fetchSenders)("%s", (platform, send) => {
    it.each([
      ["a pre-connect refusal", fetchFailure({ code: "ECONNREFUSED" }), { delivered: "no" }],
      ["a pre-connect connect timeout", fetchFailure({ code: "ETIMEDOUT", syscall: "connect" }), { delivered: "no" }],
      ["an ambiguous timeout", fetchFailure({ code: "ETIMEDOUT", syscall: "read" }), { delivered: "unknown" }],
      ["a read failure", fetchFailure({ code: "ECONNRESET" }), { delivered: "unknown" }],
      ["a timeout without a network code", timeout, { delivered: "unknown" }],
    ] as const)("reports %s with its retry hint and unchanged error text", async (_name, failure, retry) => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));

      expect(await send()).toStrictEqual({ platform, success: false, error: failure.message, retry });
    });
  });
});

describe("sendSlack input sanitization", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops channel containing shell metacharacters", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      channel: "#alerts; rm -rf /",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBeUndefined();
  });

  it("drops channel containing path traversal", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      channel: "../../etc/passwd",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBeUndefined();
  });

  it("drops channel containing command substitution", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      channel: "#ch$(whoami)",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBeUndefined();
  });

  it("drops channel containing backticks", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      channel: "#ch`whoami`",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBeUndefined();
  });

  it("accepts valid channel name and passes it through", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      channel: "#alerts",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBe("#alerts");
  });

  it("accepts valid channel ID and passes it through", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      channel: "C1234567890",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBe("C1234567890");
  });

  it("drops username containing shell metacharacters", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      username: "bot; rm -rf /",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.username).toBeUndefined();
  });

  it("drops username containing command substitution", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      username: "bot$(whoami)",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.username).toBeUndefined();
  });

  it("accepts valid username and passes it through", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      username: "OMC Bot",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.username).toBe("OMC Bot");
  });

  it("drops invalid mention and sends text without prefix", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      mention: "@everyone",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toBe(basePayload.message);
    expect(body.text).not.toContain("@everyone");
  });

  it("drops mention with injected content", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      mention: "<@U1234567890> malicious payload",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toBe(basePayload.message);
  });

  it("accepts valid Slack user mention and prepends it", async () => {
    const config: SlackNotificationConfig = {
      enabled: true,
      webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      mention: "<@U1234567890>",
    };
    await sendSlack(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.text).toMatch(/^<@U1234567890>\n/);
  });
});

describe("sendWebhook", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns not configured when disabled", async () => {
    const config: WebhookNotificationConfig = {
      enabled: false,
      url: "https://example.com/hook",
    };
    const result = await sendWebhook(config, basePayload);
    expect(result.success).toBe(false);
  });

  it("rejects HTTP URL (requires HTTPS)", async () => {
    const config: WebhookNotificationConfig = {
      enabled: true,
      url: "http://example.com/hook",
    };
    const result = await sendWebhook(config, basePayload);
    expect(result).toEqual({
      platform: "webhook",
      success: false,
      error: "Invalid URL (HTTPS required)",
    });
  });

  it("sends successfully with valid HTTPS URL", async () => {
    const config: WebhookNotificationConfig = {
      enabled: true,
      url: "https://example.com/hook",
    };
    const result = await sendWebhook(config, basePayload);
    expect(result).toEqual({ platform: "webhook", success: true });
  });

  it("includes custom headers", async () => {
    const config: WebhookNotificationConfig = {
      enabled: true,
      url: "https://example.com/hook",
      headers: { "X-Custom": "value" },
    };
    await sendWebhook(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    expect((call[1]!.headers as Record<string, string>)["X-Custom"]).toBe(
      "value",
    );
  });

  it("uses configured method", async () => {
    const config: WebhookNotificationConfig = {
      enabled: true,
      url: "https://example.com/hook",
      method: "PUT",
    };
    await sendWebhook(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[1]!.method).toBe("PUT");
  });
});

describe("dispatchNotifications", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns empty results when no platforms enabled", async () => {
    const config: NotificationConfig = { enabled: true };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result).toEqual({
      event: "session-end",
      results: [],
      anySuccess: false,
    });
  });

  it("dispatches to single enabled platform", async () => {
    const config: NotificationConfig = {
      enabled: true,
      slack: {
        enabled: true,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].platform).toBe("slack");
  });

  it("dispatches to multiple enabled platforms in parallel", async () => {
    const config: NotificationConfig = {
      enabled: true,
      slack: {
        enabled: true,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      },
      discord: {
        enabled: true,
        webhookUrl: "https://discord.com/api/webhooks/123/abc",
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
    expect(result.results.length).toBeGreaterThanOrEqual(2);
  });

  it("reports anySuccess=true when at least one platform succeeds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.includes("slack")) {
          return Promise.resolve({ ok: false, status: 500, headers: new Headers(), text: async () => "" });
        }
        return Promise.resolve({ ok: true, status: 200 });
      }),
    );
    const config: NotificationConfig = {
      enabled: true,
      slack: {
        enabled: true,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      },
      discord: {
        enabled: true,
        webhookUrl: "https://discord.com/api/webhooks/123/abc",
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
  });

  it("uses event-level platform config override", async () => {
    const config: NotificationConfig = {
      enabled: true,
      slack: {
        enabled: false,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      },
      events: {
        "session-end": {
          enabled: true,
          slack: {
            enabled: true,
            webhookUrl: "https://hooks.slack.com/services/T00/B00/override",
          },
        },
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe(
      "https://hooks.slack.com/services/T00/B00/override",
    );
  });

  it("uses discord-bot platform config", async () => {
    const config: NotificationConfig = {
      enabled: true,
      "discord-bot": {
        enabled: true,
        botToken: "test-token",
        channelId: "123456",
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
    expect(result.results[0].platform).toBe("discord-bot");
  });

  it("platforms sends only to the listed platform when slack and discord are both configured", async () => {
    const config: NotificationConfig = {
      enabled: true,
      slack: { enabled: true, webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx" },
      discord: { enabled: true, webhookUrl: "https://discord.com/api/webhooks/123/abc" },
    };
    const result = await dispatchNotifications(config, "session-end", basePayload, undefined, ["discord"]);
    expect(result.results.map((r) => r.platform)).toEqual(["discord"]);
    expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).toEqual(["https://discord.com/api/webhooks/123/abc"]);
  });

  it("platforms keeps discord and discord-bot apart, and slack and slack-bot apart", async () => {
    const config: NotificationConfig = {
      enabled: true,
      discord: { enabled: true, webhookUrl: "https://discord.com/api/webhooks/123/abc" },
      "discord-bot": { enabled: true, botToken: "test-token", channelId: "123456" },
      slack: { enabled: true, webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx" },
      "slack-bot": { enabled: true, botToken: "xoxb-test-token", channelId: "C123456" },
    };

    const discordBot = await dispatchNotifications(config, "session-end", basePayload, undefined, ["discord-bot"]);
    expect(discordBot.results.map((r) => r.platform)).toEqual(["discord-bot"]);
    expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).not.toContain("https://discord.com/api/webhooks/123/abc");

    vi.mocked(fetch).mockClear();
    const discord = await dispatchNotifications(config, "session-end", basePayload, undefined, ["discord"]);
    expect(discord.results.map((r) => r.platform)).toEqual(["discord"]);
    expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).toEqual(["https://discord.com/api/webhooks/123/abc"]);

    vi.mocked(fetch).mockClear();
    const slackBot = await dispatchNotifications(config, "session-end", basePayload, undefined, ["slack-bot"]);
    expect(slackBot.results.map((r) => r.platform)).toEqual(["slack-bot"]);
    expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).toEqual(["https://slack.com/api/chat.postMessage"]);

    vi.mocked(fetch).mockClear();
    const slack = await dispatchNotifications(config, "session-end", basePayload, undefined, ["slack"]);
    expect(slack.results.map((r) => r.platform)).toEqual(["slack"]);
    expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).toEqual(["https://hooks.slack.com/services/T00/B00/xxx"]);
  });

  it("platforms sends to the webhook and leaves a telegram platform alone when only webhook is listed", async () => {
    const config: NotificationConfig = {
      enabled: true,
      webhook: { enabled: true, url: "https://hooks.example.test/x" },
      // An invalid token: the telegram send refuses before any network call.
      telegram: { enabled: true, botToken: "not-a-token", chatId: "1" },
    };
    const webhookOnly = await dispatchNotifications(config, "session-end", basePayload, undefined, ["webhook"]);
    expect(webhookOnly.results.map((r) => r.platform)).toEqual(["webhook"]);
    expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).toEqual(["https://hooks.example.test/x"]);

    vi.mocked(fetch).mockClear();
    const telegramOnly = await dispatchNotifications(config, "session-end", basePayload, undefined, ["telegram"]);
    expect(telegramOnly.results.map((r) => r.platform)).toEqual(["telegram"]);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("an empty platforms list sends nothing", async () => {
    const config: NotificationConfig = {
      enabled: true,
      slack: { enabled: true, webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx" },
    };
    const result = await dispatchNotifications(config, "session-end", basePayload, undefined, []);
    expect(result).toEqual({ event: "session-end", results: [], anySuccess: false });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("platforms keeps Feishu out unless it is listed", async () => {
    const config: NotificationConfig = {
      enabled: true,
      feishu: { enabled: true },
      webhook: { enabled: true, url: "https://hooks.example.test/x" },
    };
    const webhookOnly = await dispatchNotifications(config, "session-end", basePayload, undefined, ["webhook"]);
    expect(webhookOnly.results.map((r) => r.platform)).toEqual(["webhook"]);

    const none = await dispatchNotifications(config, "session-end", basePayload, undefined, []);
    expect(none.results).toEqual([]);
  });

  it("completes within timeout when sends resolve quickly", async () => {
    const config: NotificationConfig = {
      enabled: true,
      slack: {
        enabled: true,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      },
    };
    const start = Date.now();
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    const elapsed = Date.now() - start;
    expect(result.anySuccess).toBe(true);
    // Should complete well under the 15s dispatch timeout
    expect(elapsed).toBeLessThan(5000);
  });

  it("clears dispatch timer when sends complete (no leak)", async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const config: NotificationConfig = {
      enabled: true,
      slack: {
        enabled: true,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      },
    };
    await dispatchNotifications(config, "session-end", basePayload);
    // The finally block should call clearTimeout
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  it("sends only to the platforms in activePlatforms when it is given", async () => {
    const config: NotificationConfig = {
      enabled: true,
      slack: {
        enabled: true,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      },
      discord: {
        enabled: true,
        webhookUrl: "https://discord.com/api/webhooks/123/abc",
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
      undefined,
      new Set<NotificationPlatform>(["slack"]),
    );
    expect(result.results.map((r) => r.platform)).toEqual(["slack"]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "https://hooks.slack.com/services/T00/B00/xxx",
    );
  });
});

describe("sendDiscordBot mention in content", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "1234567890" }),
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prepends mention to message content", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
      mention: "<@12345678901234567>",
    };
    await sendDiscordBot(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).toContain("<@12345678901234567>");
    expect(body.content).toMatch(/^<@12345678901234567>\n/);
  });

  it("prepends role mention to message content", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
      mention: "<@&98765432109876543>",
    };
    await sendDiscordBot(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).toContain("<@&98765432109876543>");
    expect(body.allowed_mentions.roles).toEqual(["98765432109876543"]);
  });

  it("sends content without mention prefix when mention is undefined", async () => {
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
    };
    await sendDiscordBot(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).toBe(basePayload.message);
  });

  it("truncates long message to fit mention within 2000 chars", async () => {
    const mention = "<@12345678901234567>";
    const longMessage = "X".repeat(2500);
    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-bot-token",
      channelId: "999888777",
      mention,
    };
    await sendDiscordBot(config, { ...basePayload, message: longMessage });
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.content).toMatch(/^<@12345678901234567>\n/);
  });
});

describe("getEffectivePlatformConfig event-level merge", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "1234567890" }),
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("inherits mention from top-level when event-level override omits it", async () => {
    const config: NotificationConfig = {
      enabled: true,
      "discord-bot": {
        enabled: true,
        botToken: "test-token",
        channelId: "123456",
        mention: "<@12345678901234567>",
      },
      events: {
        "session-idle": {
          enabled: true,
          "discord-bot": {
            enabled: true,
            botToken: "test-token",
            channelId: "123456",
          },
        },
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-idle",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).toContain("<@12345678901234567>");
  });

  it("allows event-level to override mention", async () => {
    const config: NotificationConfig = {
      enabled: true,
      "discord-bot": {
        enabled: true,
        botToken: "test-token",
        channelId: "123456",
        mention: "<@11111111111111111>",
      },
      events: {
        "session-end": {
          enabled: true,
          "discord-bot": {
            enabled: true,
            botToken: "test-token",
            channelId: "123456",
            mention: "<@22222222222222222>",
          },
        },
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).toContain("<@22222222222222222>");
    expect(body.content).not.toContain("<@11111111111111111>");
  });

  it("inherits botToken and channelId from top-level for event override", async () => {
    const config: NotificationConfig = {
      enabled: true,
      "discord-bot": {
        enabled: false,
        botToken: "inherited-token",
        channelId: "inherited-channel",
        mention: "<@12345678901234567>",
      },
      events: {
        "session-end": {
          enabled: true,
          "discord-bot": {
            enabled: true,
          },
        },
      },
    };
    const result = await dispatchNotifications(
      config,
      "session-end",
      basePayload,
    );
    expect(result.anySuccess).toBe(true);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe(
      "https://discord.com/api/v10/channels/inherited-channel/messages",
    );
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).toContain("<@12345678901234567>");
  });
});

describe("dispatcher mention separation", () => {
  it("dispatcher does not read process.env for mention resolution", async () => {
    // Read the dispatcher source to verify no process.env usage for mentions
    const fs = await import("fs");
    const path = await import("path");
    const dispatcherSource = fs.readFileSync(
      path.join(import.meta.dirname, "..", "dispatcher.ts"),
      "utf-8",
    );
    // Dispatcher should not read mention env vars; mention resolution is in config layer.
    expect(dispatcherSource).not.toContain("OMC_DISCORD_MENTION");
  });

  it("sendDiscordBot uses config.mention directly without env lookup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
    // Set env var that should NOT be read by dispatcher
    vi.stubEnv("OMC_DISCORD_MENTION", "<@99999999999999999>");

    const config: DiscordBotNotificationConfig = {
      enabled: true,
      botToken: "test-token",
      channelId: "123",
      mention: "<@11111111111111111>",
    };
    await sendDiscordBot(config, basePayload);

    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    // Should use config.mention, not env var
    expect(body.content).toContain("<@11111111111111111>");
    expect(body.content).not.toContain("<@99999999999999999>");
    expect(body.allowed_mentions.users).toEqual(["11111111111111111"]);

    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("sendDiscord uses config.mention directly without env lookup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
    vi.stubEnv("OMC_DISCORD_MENTION", "<@99999999999999999>");

    const config: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      mention: "<@&22222222222222222>",
    };
    await sendDiscord(config, basePayload);

    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.content).toContain("<@&22222222222222222>");
    expect(body.content).not.toContain("<@99999999999999999>");
    expect(body.allowed_mentions.roles).toEqual(["22222222222222222"]);

    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
});

describe("sendWebhook reply channel context", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("includes channel, to, thread_id in webhook payload when reply fields are set", async () => {
    const config: WebhookNotificationConfig = {
      enabled: true,
      url: "https://example.com/hook",
    };
    const payload = {
      ...basePayload,
      replyChannel: "#general",
      replyTarget: "@bot",
      replyThread: "thread-123",
    };
    await sendWebhook(config, payload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBe("#general");
    expect(body.to).toBe("@bot");
    expect(body.thread_id).toBe("thread-123");
  });

  it("does not include channel fields in webhook payload when reply fields are not set", async () => {
    const config: WebhookNotificationConfig = {
      enabled: true,
      url: "https://example.com/hook",
    };
    await sendWebhook(config, basePayload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body).not.toHaveProperty("channel");
    expect(body).not.toHaveProperty("to");
    expect(body).not.toHaveProperty("thread_id");
  });

  it("includes only partial reply channel fields in webhook payload", async () => {
    const config: WebhookNotificationConfig = {
      enabled: true,
      url: "https://example.com/hook",
    };
    const payload = {
      ...basePayload,
      replyChannel: "#alerts",
    };
    await sendWebhook(config, payload);
    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]!.body as string);
    expect(body.channel).toBe("#alerts");
    expect(body).not.toHaveProperty("to");
    expect(body).not.toHaveProperty("thread_id");
  });
});
