import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGlobalOmcStatePath } from "../../../utils/paths.js";
import { createDingtalkAdapter, DINGTALK_ROBOT_TOPIC } from "../../platforms/dingtalk.js";
import { decideAdapterMessage, senderAllowed, type AdapterInboundContext } from "../../platforms/inbound.js";
import { writeSecureJson } from "../../platforms/secure-json.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";

const env = {
  OMC_DINGTALK_CLIENT_ID: "app-key",
  OMC_DINGTALK_CLIENT_SECRET: "app-secret",
  OMC_DINGTALK_ALLOWED_USERS: "staff-1",
};

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "done",
  timestamp: "2026-12-18T00:00:00.000Z",
};

const SESSION_WEBHOOK = "https://oapi.example/robot/session";

let testHome = "";
beforeEach(() => {
  // Each test gets its own home; the reply target is written under OMC_HOME inside it.
  testHome = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-dingtalk-test-")));
  vi.stubEnv("HOME", testHome);
  vi.stubEnv("USERPROFILE", testHome);
  vi.stubEnv("OMC_HOME", join(testHome, "omc"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(testHome, { recursive: true, force: true });
});

interface FakeEvent {
  data?: unknown;
}

/** A WebSocket stand-in: records sent frames and lets the test emit server frames. */
class FakeSocket {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();

  constructor(readonly url: string) {
    sockets.push(this);
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", {});
  }

  emit(type: string, event: FakeEvent): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const sockets: FakeSocket[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function robotFrame(messageId: string, content: string, expiresAt = Date.now() + 60_000, senderId = "staff-1", conversationType = "1"): string {
  return JSON.stringify({
    specVersion: "1.0",
    type: "CALLBACK",
    headers: { topic: DINGTALK_ROBOT_TOPIC, messageId, contentType: "application/json" },
    data: JSON.stringify({
      msgId: messageId,
      msgtype: "text",
      text: { content },
      conversationId: "cid-1",
      conversationType,
      senderStaffId: senderId,
      senderNick: "Ann",
      sessionWebhook: SESSION_WEBHOOK,
      sessionWebhookExpiredTime: expiresAt,
    }),
  });
}

/** Routes the three DingTalk endpoints; every other URL fails the test. */
function fakeFetch(calls: Array<{ url: string; init?: RequestInit }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === "https://api.dingtalk.com/v1.0/gateway/connections/open") {
      return json({ endpoint: "wss://dingtalk.example/stream", ticket: "tk1" });
    }
    if (url.startsWith("https://oapi.dingtalk.com/gettoken?")) return json({ access_token: "at-1" });
    if (url === SESSION_WEBHOOK) return json({ errcode: 0 });
    throw new Error(`unexpected request ${url}`);
  }) as unknown as typeof fetch;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  if (!check()) throw new Error("condition not reached");
}

describe("DingTalk Stream adapter", () => {
  it("delivers a robot text message and acknowledges its frame", async () => {
    sockets.length = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch(calls),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const received: InboundMessage[] = [];
    const running = adapter.startInbound!((message) => received.push(message), controller.signal, () => {});

    await until(() => sockets.length === 1);
    expect(sockets[0].url).toBe("wss://dingtalk.example/stream?ticket=tk1");
    const gateway = JSON.parse(String(calls[0].init?.body));
    expect(gateway.subscriptions).toEqual([{ type: "CALLBACK", topic: DINGTALK_ROBOT_TOPIC }]);

    sockets[0].emit("message", { data: robotFrame("m1", "hello") });
    await until(() => received.length === 1 && sockets[0].sent.length === 1);
    expect(received).toEqual([
      { platform: "dingtalk", chat: "cid-1", senderId: "staff-1", sender: "Ann", messageId: "m1", text: "hello" },
    ]);
    expect(JSON.parse(sockets[0].sent[0])).toMatchObject({ code: 200, headers: { messageId: "m1" } });

    controller.abort();
    await running;
    expect(sockets[0].closed).toBe(true);
  });

  it("replies to the latest conversation through its sessionWebhook with the access token", async () => {
    sockets.length = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch(calls),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const running = adapter.startInbound!(() => {}, controller.signal, () => {});
    await until(() => sockets.length === 1);
    sockets[0].emit("message", { data: robotFrame("m2", "hi") });
    await until(() => sockets[0].sent.length === 1);

    const result = await adapter.send(payload);
    expect(result).toEqual({ platform: "dingtalk", success: true });
    const reply = calls.find((call) => call.url === SESSION_WEBHOOK);
    expect(reply).toBeDefined();
    expect(reply?.init?.method).toBe("POST");
    expect((reply?.init?.headers as Record<string, string>)["x-acs-dingtalk-access-token"]).toBe("at-1");
    expect(reply?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(reply?.init?.body))).toEqual({ msgtype: "text", text: { content: "done" } });

    controller.abort();
    await running;
  });

  it("sends a hook notification through an adapter that never received the message", async () => {
    sockets.length = 0;
    const listenerCalls: Array<{ url: string; init?: RequestInit }> = [];
    const listener = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch(listenerCalls),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const running = listener.startInbound!(() => {}, controller.signal, () => {});
    await until(() => sockets.length === 1);
    sockets[0].emit("message", { data: robotFrame("m6", "hello") });
    await until(() => sockets[0].sent.length === 1);

    // A hook is a separate process: its adapter instance never sees the message, only the state file.
    const hookCalls: Array<{ url: string; init?: RequestInit }> = [];
    const hook = createDingtalkAdapter({ env, fetchImpl: fakeFetch(hookCalls) });
    const result = await hook.send(payload);
    expect(result).toEqual({ platform: "dingtalk", success: true });
    expect(hookCalls.some((call) => call.url === SESSION_WEBHOOK)).toBe(true);

    controller.abort();
    await running;
  });

  it("warns at start when OMC_DINGTALK_ALLOWED_USERS lists no sender", async () => {
    sockets.length = 0;
    const logs: string[] = [];
    const adapter = createDingtalkAdapter({
      env: { ...env, OMC_DINGTALK_ALLOWED_USERS: "" },
      fetchImpl: fakeFetch([]),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const running = adapter.startInbound!(() => {}, controller.signal, (line) => logs.push(line));
    await until(() => sockets.length === 1);
    controller.abort();
    await running;
    expect(logs.some((line) => line.startsWith("WARN: OMC_DINGTALK_ALLOWED_USERS is empty"))).toBe(true);
  });

  it("does not send before a conversation has messaged this process", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createDingtalkAdapter({ env, fetchImpl: fakeFetch(calls), sleep: async () => {} });
    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
    expect(result.error).toContain("no DingTalk conversation");
    expect(calls).toHaveLength(0);
  });

  it("does not reply through a sessionWebhook that has expired", async () => {
    sockets.length = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch(calls),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const running = adapter.startInbound!(() => {}, controller.signal, () => {});
    await until(() => sockets.length === 1);
    sockets[0].emit("message", { data: robotFrame("m3", "late", Date.now() - 1) });
    await until(() => sockets[0].sent.length === 1);

    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
    expect(calls.some((call) => call.url === SESSION_WEBHOOK)).toBe(false);

    controller.abort();
    await running;
  });

  it("does not reply to a conversation opened by a sender outside OMC_DINGTALK_ALLOWED_USERS", async () => {
    sockets.length = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch(calls),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const received: InboundMessage[] = [];
    const running = adapter.startInbound!((message) => received.push(message), controller.signal, () => {});
    await until(() => sockets.length === 1);
    sockets[0].emit("message", { data: robotFrame("m4", "from a stranger", Date.now() + 60_000, "staff-2") });
    await until(() => sockets[0].sent.length === 1);

    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
    expect(calls.some((call) => call.url === SESSION_WEBHOOK)).toBe(false);
    expect(received.map((message) => message.senderId)).toEqual(["staff-2"]);

    controller.abort();
    await running;
  });

  it("refuses to send once the sender is removed from the allow list, without a network request", async () => {
    sockets.length = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const listener = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch(calls),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const running = listener.startInbound!(() => {}, controller.signal, () => {});
    await until(() => sockets.length === 1);
    sockets[0].emit("message", { data: robotFrame("m7", "hello") });
    await until(() => sockets[0].sent.length === 1);
    controller.abort();
    await running;

    const allowed = await createDingtalkAdapter({ env, fetchImpl: fakeFetch(calls) }).send(payload);
    expect(allowed).toEqual({ platform: "dingtalk", success: true });

    calls.length = 0;
    const removed = createDingtalkAdapter({ env: { ...env, OMC_DINGTALK_ALLOWED_USERS: "staff-2" }, fetchImpl: fakeFetch(calls) });
    const result = await removed.send(payload);
    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("treats a reply target saved without its sender as none", async () => {
    writeSecureJson(getGlobalOmcStatePath("notify", "dingtalk-state.json"), {
      replyTarget: { url: SESSION_WEBHOOK, expiresAt: Date.now() + 60_000 },
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createDingtalkAdapter({ env, fetchImpl: fakeFetch(calls) });
    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
    expect(result.error).toContain("no DingTalk conversation");
    expect(calls).toHaveLength(0);
  });

  it("does not take a group conversation as the reply target, even when an allowed sender writes in it", async () => {
    sockets.length = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch(calls),
      webSocketImpl: FakeSocket as never,
      sleep: async () => {},
    });
    const controller = new AbortController();
    const received: InboundMessage[] = [];
    const running = adapter.startInbound!((message) => received.push(message), controller.signal, () => {});
    await until(() => sockets.length === 1);
    sockets[0].emit("message", { data: robotFrame("m5", "in a group", Date.now() + 60_000, "staff-1", "2") });
    await until(() => sockets[0].sent.length === 1);

    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
    expect(calls.some((call) => call.url === SESSION_WEBHOOK)).toBe(false);
    expect(received.map((message) => message.messageId)).toEqual(["m5"]);

    controller.abort();
    await running;
  });

  it("logs one error and does not connect when the runtime has no WebSocket", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const logs: string[] = [];
    const controller = new AbortController();
    // The sleep stops the loop, so a version that keeps retrying ends the test instead of spinning.
    const adapter = createDingtalkAdapter({ env, fetchImpl: fakeFetch(calls), sleep: async () => controller.abort() });
    vi.stubGlobal("WebSocket", undefined);
    try {
      await adapter.startInbound!(() => {}, controller.signal, (message) => logs.push(message));
    } finally {
      vi.unstubAllGlobals();
    }
    expect(logs.filter((line) => line.startsWith("ERROR"))).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it("starts the reconnect pause from the shortest again after a connection that opened", async () => {
    let attempts = 0;
    const pauses: number[] = [];
    const controller = new AbortController();
    class ScriptedSocket {
      private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();

      constructor(readonly url: string) {
        const attempt = ++attempts;
        queueMicrotask(() => {
          if (attempt === 3) this.fire("open", {});
          this.fire("close", {});
        });
      }

      addEventListener(type: string, listener: (event: FakeEvent) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }

      send(): void {
        // Frames sent by the adapter are not checked here.
      }

      close(): void {
        // The scripted socket closes on its own.
      }

      private fire(type: string, event: FakeEvent): void {
        for (const listener of this.listeners.get(type) ?? []) listener(event);
      }
    }
    const adapter = createDingtalkAdapter({
      env,
      fetchImpl: fakeFetch([]),
      webSocketImpl: ScriptedSocket as never,
      sleep: async (ms) => {
        pauses.push(ms);
        if (pauses.length === 4) controller.abort();
      },
    });
    await adapter.startInbound!(() => {}, controller.signal, () => {});
    expect(pauses).toEqual([2000, 5000, 2000, 5000]);
  });

  it("aborts a stalled gateway request at the timeout and reconnects", async () => {
    sockets.length = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const logs: string[] = [];
    const pauses: number[] = [];
    const expired = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expired.signal);
    const controller = new AbortController();
    let attempts = 0;
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (++attempts === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timed out")));
        });
      }
      return Promise.resolve(json({ endpoint: "wss://dingtalk.example/stream", ticket: "tk1" }));
    }) as unknown as typeof fetch;
    const adapter = createDingtalkAdapter({
      env,
      fetchImpl,
      webSocketImpl: FakeSocket as never,
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });
    let running: Promise<void> | undefined;
    try {
      running = adapter.startInbound!(() => {}, controller.signal, (message) => logs.push(message));
      await until(() => calls.length === 1);
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(calls[0].init?.signal).toBe(expired.signal);
      expired.abort();
      await until(() => sockets.length === 1);
      expect(pauses).toEqual([2000]);
      expect(logs.some((line) => line.startsWith("WARN: DingTalk stream connect failed") && line.includes("timed out"))).toBe(true);
      expect(calls.map((call) => call.url)).toEqual([
        "https://api.dingtalk.com/v1.0/gateway/connections/open",
        "https://api.dingtalk.com/v1.0/gateway/connections/open",
      ]);
      expect(sockets[0].url).toBe("wss://dingtalk.example/stream?ticket=tk1");
      controller.abort();
      await running;
      expect(sockets[0].closed).toBe(true);
    } finally {
      controller.abort();
      await running;
      timeout.mockRestore();
    }
  });

  it("gates senders: only names in OMC_DINGTALK_ALLOWED_USERS reach the router", () => {
    const allowed = (platform: string, senderId: string) =>
      senderAllowed(platform, senderId, env, "/nonexistent/allow-dingtalk.json");
    const context: AdapterInboundContext = {
      routes: [],
      allowed,
      firstSeen: () => true,
      lookupReply: () => null,
      paneOfSession: () => undefined,
    };
    const base = { platform: "dingtalk", chat: "cid-1", sender: "x", messageId: "m9", text: "hi" };
    expect(decideAdapterMessage({ ...base, senderId: "staff-2" }, context)).toEqual({
      action: "drop",
      reason: "sender-not-allowed",
    });
    expect(decideAdapterMessage({ ...base, senderId: "staff-1" }, context)).toEqual({ action: "none" });
  });
});
