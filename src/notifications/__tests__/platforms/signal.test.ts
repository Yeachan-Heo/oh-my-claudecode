import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runSignalInbound, sendSignal, signalMessageFromEvent, splitForSignal, SIGNAL_MAX_MESSAGE_CHARS, type SignalSettings } from "../../platforms/signal.js";
import type { NotificationPayload } from "../../types.js";

const ACCOUNT = "+15550000001";
const OWNER = "+15550000002";
const OTHER = "+15550000003";
const BASE = "http://signal.example";

const env = {
  OMC_SIGNAL_ACCOUNT: ACCOUNT,
  OMC_SIGNAL_RECIPIENT: OWNER,
  OMC_SIGNAL_BASE_URL: BASE,
};

const selfChatEnv = { ...env, OMC_SIGNAL_SELF_CHAT: "1" };

const settings: SignalSettings = { baseUrl: BASE, account: ACCOUNT, recipient: OWNER, selfChat: false };
const selfChatSettings: SignalSettings = { ...settings, selfChat: true };

function payload(message: string): NotificationPayload {
  return { event: "session-idle", sessionId: "s1", message, timestamp: "2026-12-18T00:00:00.000Z" };
}

/** A sent-record file under a fresh temporary directory, so no test writes to the real OMC state. */
function tempSentFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omc-signal-sent-")), "sent.json");
}

function rpcResponse(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: "x", result }), { status: 200 });
}

function rpcError(message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: "x", error: { code: -1, message } }), { status: 200 });
}

/** One server-sent event per entry; each entry is the JSON of the receive payload. */
function eventStream(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`event: receive\ndata: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

/** The bytes of one stream, delivered in reads that end at the given offsets. */
function chunkedStream(bytes: Uint8Array, cuts: number[]): Response {
  const edges = [0, ...cuts, bytes.length];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i + 1 < edges.length; i++) controller.enqueue(bytes.slice(edges[i], edges[i + 1]));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

function directMessage(sourceNumber: string, timestamp: number, message: string, extra: Record<string, unknown> = {}) {
  return {
    envelope: { sourceNumber, timestamp, dataMessage: { timestamp, message, ...extra } },
    account: ACCOUNT,
  };
}

function noteToSelf(timestamp: number, message: string, destination = ACCOUNT) {
  return {
    envelope: {
      sourceNumber: ACCOUNT,
      timestamp,
      syncMessage: { sentMessage: { timestamp, message, destination } },
    },
    account: ACCOUNT,
  };
}

describe("signal send", () => {
  it("sends one message to the recipient through the JSON-RPC send and returns the timestamp", async () => {
    const fetchImpl = vi.fn(async () => rpcResponse({ timestamp: 1700 }));
    const result = await sendSignal(payload("hello"), env, fetchImpl as unknown as typeof fetch, tempSentFile());
    expect(result).toEqual({ platform: "signal", success: true, messageId: "1700" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/rpc`);
    const body = JSON.parse(init.body as string);
    expect(body.method).toBe("send");
    expect(body.params).toEqual({ account: ACCOUNT, recipient: [OWNER], message: "hello" });
  });

  it("splits text above 8000 characters into two sends", async () => {
    const fetchImpl = vi.fn(async () => rpcResponse({ timestamp: 1701 }));
    const result = await sendSignal(payload("x".repeat(9000)), env, fetchImpl as unknown as typeof fetch, tempSentFile());
    expect(result.success).toBe(true);
    expect(SIGNAL_MAX_MESSAGE_CHARS).toBe(8000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const first = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    const second = JSON.parse((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
    expect(first.params.message).toHaveLength(8000);
    expect(second.params.message).toHaveLength(1000);
  });

  it("stops at the first failed send and reports its error", async () => {
    const fetchImpl = vi.fn(async () => rpcError("account not registered"));
    const result = await sendSignal(payload("x".repeat(9000)), env, fetchImpl as unknown as typeof fetch, tempSentFile());
    expect(result.success).toBe(false);
    expect(result.error).toContain("account not registered");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports a network failure without throwing", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const result = await sendSignal(payload("hello"), env, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("reports a missing account and a missing recipient", async () => {
    const fetchImpl = vi.fn();
    const noAccount = await sendSignal(payload("hi"), {}, fetchImpl as unknown as typeof fetch);
    expect(noAccount).toEqual({ platform: "signal", success: false, error: "OMC_SIGNAL_ACCOUNT is not set" });
    const noRecipient = await sendSignal(payload("hi"), { OMC_SIGNAL_ACCOUNT: ACCOUNT }, fetchImpl as unknown as typeof fetch);
    expect(noRecipient).toEqual({ platform: "signal", success: false, error: "OMC_SIGNAL_RECIPIENT is not set" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("self-chat refuses a recipient other than the account without any rpc call", async () => {
    const fetchImpl = vi.fn(async () => rpcResponse({ timestamp: 1 }));
    const result = await sendSignal(payload("hi"), selfChatEnv, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("self-chat sends to the account itself", async () => {
    const fetchImpl = vi.fn(async () => rpcResponse({ timestamp: 1702 }));
    const result = await sendSignal(payload("hi"), { ...selfChatEnv, OMC_SIGNAL_RECIPIENT: ACCOUNT }, fetchImpl as unknown as typeof fetch, tempSentFile());
    expect(result.success).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("splitForSignal never cuts a code point", () => {
    const text = "\u{1F600}".repeat(8001);
    const parts = splitForSignal(text);
    expect(parts).toHaveLength(2);
    expect(Array.from(parts[0])).toHaveLength(8000);
    expect(parts.join("")).toBe(text);
  });
});

describe("signal inbound", () => {
  it("hands a direct message from an allowed number to onMessage", async () => {
    const controller = new AbortController();
    const received: { senderId: string; text: string; messageId: string; chat: string; replyTo?: string }[] = [];
    const fetchImpl = vi.fn(async () => eventStream([directMessage(OTHER, 1800, "continue")]));
    await runSignalInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        received.push({ senderId: message.senderId, text: message.text, messageId: message.messageId, chat: message.chat, replyTo: message.replyTo });
        controller.abort();
      },
    });
    expect(received).toEqual([{ senderId: OTHER, text: "continue", messageId: `1800:${OTHER}`, chat: OTHER, replyTo: undefined }]);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/events?account=${encodeURIComponent(ACCOUNT)}`);
  });

  it("passes the quoted message id as replyTo", async () => {
    const controller = new AbortController();
    const received: (string | undefined)[] = [];
    const fetchImpl = vi.fn(async () => eventStream([directMessage(OTHER, 1810, "yes", { quote: { id: 3000 } })]));
    await runSignalInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        received.push(message.replyTo);
        controller.abort();
      },
    });
    expect(received).toEqual(["3000"]);
  });

  it("outside self-chat, a message from this account is an echo and is ignored", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const fetchImpl = vi.fn(async () =>
      eventStream([
        { envelope: { sourceNumber: ACCOUNT, timestamp: 7001, dataMessage: { timestamp: 7001, message: "echo" } }, account: ACCOUNT },
        directMessage(OTHER, 7002, "real"),
      ]),
    );
    await runSignalInbound({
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
    expect(received).toEqual(["real"]);
  });

  it("a message this account sent is not injected back, while a new note to self is", async () => {
    const controller = new AbortController();
    const received: { text: string; senderId: string }[] = [];
    const sentFile = join(mkdtempSync(join(tmpdir(), "omc-signal-sent-")), "sent.json");
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/v1/rpc")) return rpcResponse({ timestamp: 4242 });
      return eventStream([
        { envelope: { sourceNumber: ACCOUNT, timestamp: 4242, dataMessage: { timestamp: 4242, message: "our notification" } }, account: ACCOUNT },
        noteToSelf(4242, "our notification"),
        noteToSelf(4243, "note to self"),
      ]);
    });
    const sent = await sendSignal(
      payload("our notification"),
      { ...selfChatEnv, OMC_SIGNAL_RECIPIENT: ACCOUNT },
      fetchImpl as unknown as typeof fetch,
      sentFile,
    );
    expect(sent.success).toBe(true);
    await runSignalInbound({
      settings: selfChatSettings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      sentFile,
      onMessage: (message) => {
        received.push({ text: message.text, senderId: message.senderId });
        controller.abort();
      },
    });
    expect(received).toEqual([{ text: "note to self", senderId: ACCOUNT }]);
  });

  it("reassembles an event cut across reads, inside a line and inside a multi-byte character", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const event = JSON.stringify(directMessage(OTHER, 1820, "héllo ✓"));
    const bytes = new TextEncoder().encode(`: keepalive\nevent: receive\ndata: ${event}\n\n`);
    // The first byte of the check mark (E2 9C 93): the second cut leaves the character split between two reads.
    const mark = bytes.indexOf(0xe2);
    expect(mark).toBeGreaterThan(0);
    const fetchImpl = vi.fn(async () => chunkedStream(bytes, [10, mark + 1, mark + 2]));
    await runSignalInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      sentFile: tempSentFile(),
      onMessage: (message) => {
        received.push(message.text);
        controller.abort();
      },
    });
    expect(received).toEqual(["héllo ✓"]);
  });

  it("logs a message whose envelope has no sender number instead of dropping it silently", async () => {
    const controller = new AbortController();
    const logs: string[] = [];
    const received: string[] = [];
    const withoutNumber = {
      envelope: { sourceUuid: "3f2c9a", timestamp: 1830, dataMessage: { timestamp: 1830, message: "hi" } },
      account: ACCOUNT,
    };
    const fetchImpl = vi.fn(async () => eventStream([withoutNumber]));
    await runSignalInbound({
      settings,
      signal: controller.signal,
      log: (message) => {
        logs.push(message);
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => controller.abort(),
      sentFile: tempSentFile(),
      onMessage: (message) => {
        received.push(message.text);
      },
    });
    expect(received).toEqual([]);
    expect(logs.filter((line) => line.includes("sender number"))).toHaveLength(1);
  });

  it("outside self-chat, a note to self is not a message, while a direct message from the owner is", () => {
    const sentFile = tempSentFile();
    expect(signalMessageFromEvent(JSON.stringify(noteToSelf(9001, "note")), settings, 9000, sentFile)).toBeNull();
    expect(signalMessageFromEvent(JSON.stringify(noteToSelf(9002, "note", OTHER)), settings, 9000, sentFile)).toBeNull();
    expect(signalMessageFromEvent(JSON.stringify(directMessage(OWNER, 9003, "dm")), settings, 9000, sentFile)?.text).toBe("dm");
  });

  it("an echo of a send made by another module instance is not injected back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-signal-echo-"));
    const sentFile = join(dir, "sent.json");
    try {
      const fetchImpl = vi.fn(async () => rpcResponse({ timestamp: 5151 }));
      const sent = await sendSignal(
        payload("our notification"),
        { ...selfChatEnv, OMC_SIGNAL_RECIPIENT: ACCOUNT },
        fetchImpl as unknown as typeof fetch,
        sentFile,
      );
      expect(sent.success).toBe(true);
      // A fresh module instance stands in for the listener process, which never saw the send.
      vi.resetModules();
      const listener = await import("../../platforms/signal.js");
      const echo = listener.signalMessageFromEvent(JSON.stringify(noteToSelf(5151, "our notification")), selfChatSettings, Date.now(), sentFile);
      expect(echo).toBeNull();
      // Positive control: the same fresh instance and sent file let a note that was not sent through.
      const fresh = listener.signalMessageFromEvent(JSON.stringify(noteToSelf(5152, "new note")), selfChatSettings, Date.now(), sentFile);
      expect(fresh).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps one echo record per sent timestamp, so a later send does not drop an earlier record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-signal-records-"));
    const sentFile = join(dir, "sent.json");
    try {
      for (const timestamp of [6001, 6002]) {
        const fetchImpl = vi.fn(async () => rpcResponse({ timestamp }));
        const sent = await sendSignal(payload("our notification"), { ...selfChatEnv, OMC_SIGNAL_RECIPIENT: ACCOUNT }, fetchImpl as unknown as typeof fetch, sentFile);
        expect(sent.success).toBe(true);
      }
      expect(readdirSync(`${sentFile}.d`).sort()).toEqual(["6001.json", "6002.json"]);
      expect(signalMessageFromEvent(JSON.stringify(noteToSelf(6001, "our notification")), selfChatSettings, Date.now(), sentFile)).toBeNull();
      expect(signalMessageFromEvent(JSON.stringify(noteToSelf(6002, "our notification")), selfChatSettings, Date.now(), sentFile)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a send whose echo record cannot be written still succeeds and sends every part", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-signal-blocked-"));
    try {
      // The parent of the record directory is a regular file, so writing the record fails.
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "not a directory");
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(rpcResponse({ timestamp: 7001 }))
        .mockResolvedValueOnce(rpcResponse({ timestamp: 7002 }));
      const sent = await sendSignal(payload("x".repeat(9000)), env, fetchImpl as unknown as typeof fetch, join(blocker, "sent.json"));
      expect(sent).toEqual({ platform: "signal", success: true, messageId: "7001" });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("self-chat drops direct messages from other numbers and keeps the note to self", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const fetchImpl = vi.fn(async () => eventStream([directMessage(OTHER, 5001, "dm"), noteToSelf(5002, "note")]));
    await runSignalInbound({
      settings: selfChatSettings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        received.push(message.text);
        controller.abort();
      },
    });
    expect(received).toEqual(["note"]);
  });

  it("ignores a message sent to another number that this account sent from another device", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const fetchImpl = vi.fn(async () => eventStream([noteToSelf(5101, "to someone else", OTHER), noteToSelf(5102, "note")]));
    await runSignalInbound({
      settings: selfChatSettings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        received.push(message.text);
        controller.abort();
      },
    });
    expect(received).toEqual(["note"]);
  });

  it("ignores group messages", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const fetchImpl = vi.fn(async () =>
      eventStream([directMessage(OTHER, 6001, "in group", { groupInfo: { groupId: "g1" } }), directMessage(OTHER, 6002, "direct")]),
    );
    await runSignalInbound({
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
    expect(received).toEqual(["direct"]);
  });

  it("ignores events for another account", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    const other = { ...directMessage(OTHER, 6101, "wrong account"), account: OTHER };
    const fetchImpl = vi.fn(async () => eventStream([other, directMessage(OTHER, 6102, "right account")]));
    await runSignalInbound({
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
    expect(received).toEqual(["right account"]);
  });

  it("reconnects after a failed subscribe and logs it once", async () => {
    const controller = new AbortController();
    const log = vi.fn();
    const sleep = vi.fn(async () => {});
    const received: string[] = [];
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(eventStream([directMessage(OTHER, 8001, "after retry")]));
    await runSignalInbound({
      settings,
      signal: controller.signal,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: sleep as unknown as (ms: number, signal: AbortSignal) => Promise<void>,
      onMessage: (message) => {
        received.push(message.text);
        controller.abort();
      },
    });
    expect(sleep).toHaveBeenCalledWith(2000, expect.anything());
    expect(log).toHaveBeenCalledTimes(1);
    expect(received).toEqual(["after retry"]);
  });
});
