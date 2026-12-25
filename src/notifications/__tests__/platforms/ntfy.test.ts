import { describe, expect, it, vi } from "vitest";
import {
  NTFY_INBOUND_WARNING,
  NTFY_MAX_MESSAGE_BYTES,
  ntfyAdapter,
  ntfyAuthorization,
  runNtfyInbound,
  sendNtfy,
  splitForNtfy,
  type NtfySettings,
} from "../../platforms/ntfy.js";
import type { NotificationPayload } from "../../types.js";

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "x".repeat(5000),
  timestamp: "2026-12-18T00:00:00.000Z",
};

const env = {
  OMC_NTFY_TOPIC: "omc-topic",
  OMC_NTFY_SERVER_URL: "https://ntfy.example",
  OMC_NTFY_TOKEN: "tk_x",
};

function jsonResponse(status: number): Response {
  return new Response("", { status });
}

function streamResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

describe("ntfy publish", () => {
  it("splits text longer than 4096 bytes into two publications", () => {
    expect(NTFY_MAX_MESSAGE_BYTES).toBe(4096);
    expect(splitForNtfy("x".repeat(5000))).toHaveLength(2);
    expect(splitForNtfy("short")).toEqual(["short"]);
  });

  it("splits by UTF-8 bytes, since the limit counts bytes: 3000 two-byte letters are two publications", () => {
    const parts = splitForNtfy("ż".repeat(3000));
    expect(parts).toHaveLength(2);
    expect(parts.every((part) => Buffer.byteLength(part, "utf8") <= 4096)).toBe(true);
    expect(parts.join("")).toBe("ż".repeat(3000));
  });

  it("uses Bearer for a token and Basic for user:password", () => {
    expect(ntfyAuthorization("tk_x")).toBe("Bearer tk_x");
    expect(ntfyAuthorization("user:pass")).toBe(`Basic ${Buffer.from("user:pass").toString("base64")}`);
    expect(ntfyAuthorization(undefined)).toBeUndefined();
  });

  it("publishes 5000 characters as two messages with the bearer token and the event as title", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200));
    const result = await sendNtfy(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "ntfy", success: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://ntfy.example/omc-topic");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tk_x");
    expect(headers.Title).toBe("session-idle");
    expect(headers.Tags).toBe("omc-own");
    expect(init.signal).toBeDefined();
    expect(headers["X-Markdown"]).toBeUndefined();
  });

  it("reports a failed publication without publishing the rest", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(500));
    const result = await sendNtfy(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("gives each publication a 10 s request timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fetchImpl = vi.fn(async () => jsonResponse(200));
      await sendNtfy({ ...payload, message: "short" }, env, fetchImpl as unknown as typeof fetch);
      expect(timeout).toHaveBeenCalledWith(10_000);
      const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(init.signal).toBeInstanceOf(AbortSignal);
    } finally {
      timeout.mockRestore();
    }
  });

  it("reports a missing topic", async () => {
    const result = await sendNtfy(payload, {}, vi.fn() as unknown as typeof fetch);
    expect(result).toEqual({ platform: "ntfy", success: false, error: "OMC_NTFY_TOPIC is not set" });
  });
});

describe("ntfy inbound", () => {
  const settings: NtfySettings = {
    serverUrl: "https://ntfy.example",
    topic: "omc-topic",
    publishTopic: "omc-topic",
    token: "tk_x",
    markdown: false,
  };

  it("hands the message of the topic to onMessage", async () => {
    const controller = new AbortController();
    const received: { text: string; senderId: string }[] = [];
    const fetchImpl = vi.fn(async () =>
      streamResponse([
        `{"id":"m1","time":1,"event":"open","topic":"omc-topic"}\n`,
        `{"id":"m2","time":2,"event":"message","topic":"omc-topic","message":"continue"}\n`,
      ]),
    );
    await runNtfyInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        received.push({ text: message.text, senderId: message.senderId });
        controller.abort();
      },
    });
    expect(received).toEqual([{ text: "continue", senderId: "omc-topic" }]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/ntfy\.example\/omc-topic\/json\?since=\d+$/);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tk_x");
  });

  it("drops a message the adapter published itself, tagged omc-own", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const fetchImpl = vi.fn(async () =>
      streamResponse([
        `{"id":"m1","time":1,"event":"message","topic":"omc-topic","message":"own notice","tags":["omc-own"]}\n`,
        `{"id":"m2","time":2,"event":"message","topic":"omc-topic","message":"continue"}\n`,
      ]),
    );
    await runNtfyInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        received.push(message.text);
        controller.abort();
      },
    });
    expect(received).toEqual(["continue"]);
  });

  it("does not subscribe without a token, since an open topic trusts every publisher", async () => {
    const log = vi.fn();
    const fetchImpl = vi.fn(async () => jsonResponse(401));
    await runNtfyInbound({
      settings: { ...settings, token: undefined },
      signal: new AbortController().signal,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: vi.fn(),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("OMC_NTFY_TOKEN"));
  });

  it("reconnects before the first message with the start time as since, so a gap before it loses nothing", async () => {
    const controller = new AbortController();
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      if (urls.length === 1) return streamResponse([]);
      controller.abort();
      return streamResponse([]);
    });
    await runNtfyInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: () => {},
    });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/\/omc-topic\/json\?since=\d+$/);
    expect(urls[1]).toBe(urls[0]);
  });

  it("reconnects from the last message it saw, so a message published during a gap is not lost", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string) => {
      urls.push(String(input));
      return urls.length === 1
        ? streamResponse([
            `{"id":"o1","time":1,"event":"open","topic":"omc-topic"}\n`,
            `{"id":"m2","time":2,"event":"message","topic":"omc-topic","message":"first"}\n`,
            `{"id":"k1","time":3,"event":"keepalive","topic":"omc-topic"}\n`,
          ])
        : streamResponse([`{"id":"m3","time":4,"event":"message","topic":"omc-topic","message":"gap"}\n`]);
    });
    await runNtfyInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        received.push(message.text);
        if (received.length === 2) controller.abort();
      },
    });
    expect(received).toEqual(["first", "gap"]);
    expect(urls[1]).toBe("https://ntfy.example/omc-topic/json?since=m2");
  });

  it("stops at 401 after one log line and never delivers", async () => {
    const controller = new AbortController();
    const log = vi.fn();
    const onMessage = vi.fn();
    const fetchImpl = vi.fn(async () => jsonResponse(401));
    await runNtfyInbound({
      settings,
      signal: controller.signal,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("reconnects when the stream stays silent past the idle limit", async () => {
    const controller = new AbortController();
    const log = vi.fn();
    const fetchImpl = vi.fn(async () => {
      if (fetchImpl.mock.calls.length >= 3) controller.abort();
      return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
    });
    await runNtfyInbound({
      settings,
      signal: controller.signal,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      idleMs: 10,
      onMessage: () => {},
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no event"));
  });

  it("warns at inbound start that the topic is the sender check, also with a token", async () => {
    process.env.OMC_NTFY_TOPIC = "omc-topic";
    process.env.OMC_NTFY_SERVER_URL = "https://ntfy.example";
    process.env.OMC_NTFY_TOKEN = "tk_x";
    const controller = new AbortController();
    controller.abort();
    const log = vi.fn();
    try {
      await ntfyAdapter.startInbound?.(() => {}, controller.signal, log);
    } finally {
      delete process.env.OMC_NTFY_TOPIC;
      delete process.env.OMC_NTFY_SERVER_URL;
      delete process.env.OMC_NTFY_TOKEN;
    }
    expect(NTFY_INBOUND_WARNING).toContain("Reserve the topic");
    expect(log).toHaveBeenCalledWith(NTFY_INBOUND_WARNING);
  });
});
