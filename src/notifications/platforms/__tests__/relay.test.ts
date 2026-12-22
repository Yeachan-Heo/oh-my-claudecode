/**
 * Relay adapter (OMC_RELAY=1): the URL must be https, or plain http to a loopback literal; a send carries the bearer
 * secret and one idempotency key; the approval prompt becomes buttons only when the connector advertises them; inbound
 * messages resume from the stored cursor. Fetch is a stub, so no network is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";
import { DISPATCH_TIMEOUT_MS } from "../../dispatcher.js";
import { RELAY_CAPABILITIES_TIMEOUT_MS, RELAY_PLATFORM_ID, RELAY_SEND_TIMEOUT_MS, runRelayInbound, sendRelay } from "../relay.js";

const SECRET = "relay-secret-0123456789";
const BASE = "https://relay.example.test";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-adapter-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function payload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    event: "session-idle",
    sessionId: "s1",
    message: "Session is idle",
    timestamp: "2026-12-18T00:00:00.000Z",
    ...overrides,
  } as NotificationPayload;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("relay URL and send", () => {
  it("refuses a plain http URL to a public host without any request", async () => {
    const fetchImpl = vi.fn();
    const result = await sendRelay(payload(), {
      config: { url: "http://example.com" },
      secret: SECRET,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/https|loopback/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends one request with the bearer secret and an idempotency key to a loopback URL", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/relay/capabilities")) return jsonResponse(200, { supported_ops: ["send"] });
      return jsonResponse(200, { success: true, message_id: "77" });
    });
    const result = await sendRelay(payload(), {
      config: { url: "http://127.0.0.1:8080", platform: "telegram", target: "42" },
      secret: SECRET,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      idempotencyKey: "key-1",
    });
    expect(result).toEqual({ platform: RELAY_PLATFORM_ID, success: true, messageId: "77" });
    const sends = calls.filter((call) => call.url.endsWith("/relay/send"));
    expect(sends).toHaveLength(1);
    const headers = sends[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${SECRET}`);
    const body = JSON.parse(String(sends[0].init.body));
    expect(body).toMatchObject({
      platform: "telegram",
      target: "42",
      text: "Session is idle",
      idempotency_key: "key-1",
    });
    expect(body.buttons).toBeUndefined();
  });

  it("sends an approval prompt as buttons only when the connector advertises buttons", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const make = (ops: string[]) =>
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/relay/capabilities")) return jsonResponse(200, { supported_ops: ops });
        bodies.push(JSON.parse(String(init.body)));
        return jsonResponse(200, { success: true, message_id: "9" });
      });
    const approval = payload({ event: "approval-request", message: "Approve the deploy?" });

    await sendRelay(approval, {
      config: { url: BASE, platform: "telegram" },
      secret: SECRET,
      fetchImpl: make(["send"]) as unknown as typeof fetch,
    });
    expect(bodies[0].text).toBe("Approve the deploy?");
    expect(bodies[0].buttons).toBeUndefined();

    await sendRelay(approval, {
      config: { url: BASE, platform: "telegram" },
      secret: SECRET,
      fetchImpl: make(["send", "buttons"]) as unknown as typeof fetch,
    });
    const buttons = bodies[1].buttons as Array<{ text: string; data: string }>;
    expect(buttons.map((button) => button.data)).toEqual(["approve", "deny"]);
  });
});

describe("relay request budget", () => {
  it("keeps a capabilities lookup and a send together inside the dispatcher's overall limit", () => {
    expect(RELAY_CAPABILITIES_TIMEOUT_MS + RELAY_SEND_TIMEOUT_MS).toBeLessThanOrEqual(DISPATCH_TIMEOUT_MS);
  });
});

describe("relay inbound", () => {
  it("delivers the stored messages in order and resumes from the saved cursor", async () => {
    const cursorFile = join(dir, "cursor.json");
    const records = [
      { seq: 1, platform: "telegram", chat: "42", reply_to_message_id: "77", sender: "alice", sender_id: "7", text: "one" },
      { seq: 2, platform: "telegram", chat: "42", reply_to_message_id: "77", sender: "alice", sender_id: "7", text: "two" },
      { seq: 3, platform: "telegram", chat: "42", sender: "bob", sender_id: "8", text: "three" },
    ];
    const seen: string[] = [];
    const afterValues: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const after = Number(new URL(url).searchParams.get("after"));
      afterValues.push(String(after));
      const pending = records.filter((record) => record.seq > after);
      if (pending.length === 0) {
        controller.abort();
        return jsonResponse(200, { messages: [], buffer: "b1" });
      }
      return jsonResponse(200, { messages: pending, buffer: "b1" });
    });
    const controller = new AbortController();
    const onMessage = (message: InboundMessage) => {
      seen.push(message.text);
      expect(message.platform).toBe(RELAY_PLATFORM_ID);
    };

    await runRelayInbound({
      config: { url: BASE },
      secret: SECRET,
      onMessage,
      signal: controller.signal,
      log: () => {},
      cursorFile,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });
    expect(seen).toEqual(["one", "two", "three"]);
    expect(JSON.parse(readFileSync(cursorFile, "utf-8"))).toEqual({ after: 3, buffer: "b1" });
    expect(statSync(cursorFile).mode & 0o777).toBe(0o600);

    const again = new AbortController();
    const secondFetch = vi.fn(async (url: string) => {
      afterValues.push(new URL(url).searchParams.get("after") ?? "");
      again.abort();
      return jsonResponse(200, { messages: [], buffer: "b1" });
    });
    const second: string[] = [];
    await runRelayInbound({
      config: { url: BASE },
      secret: SECRET,
      onMessage: (message) => second.push(message.text),
      signal: again.signal,
      log: () => {},
      cursorFile,
      fetchImpl: secondFetch as unknown as typeof fetch,
      sleep: async () => {},
    });
    expect(second).toEqual([]);
    expect(afterValues[afterValues.length - 1]).toBe("3");
  });

  it("reads a connector with another buffer from its first record", async () => {
    const cursorFile = join(dir, "cursor.json");
    writeFileSync(cursorFile, JSON.stringify({ after: 3, buffer: "old" }));
    const fresh = [
      { seq: 1, platform: "telegram", chat: "42", sender: "alice", sender_id: "7", text: "one" },
      { seq: 2, platform: "telegram", chat: "42", sender: "alice", sender_id: "7", text: "two" },
    ];
    const afterSeen: string[] = [];
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (url: string) => {
      const after = Number(new URL(url).searchParams.get("after"));
      afterSeen.push(String(after));
      if (after === 2) controller.abort();
      return jsonResponse(200, { messages: fresh.filter((record) => record.seq > after), buffer: "new" });
    });
    const seen: string[] = [];
    await runRelayInbound({
      config: { url: BASE },
      secret: SECRET,
      onMessage: (message) => seen.push(message.text),
      signal: controller.signal,
      log: () => {},
      cursorFile,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });
    expect(seen).toEqual(["one", "two"]);
    expect(afterSeen).toEqual(["3", "0", "2"]);
    expect(JSON.parse(readFileSync(cursorFile, "utf-8"))).toEqual({ after: 2, buffer: "new" });
  });
});
