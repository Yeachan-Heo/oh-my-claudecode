/**
 * Relay adapter (OMC_RELAY=1): the URL must be https, or plain http to a loopback literal; a send carries the bearer
 * secret and one idempotency key; the approval prompt becomes buttons only when the connector advertises them; inbound
 * messages resume from the stored cursor. Fetch is a stub, so no network is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";
import { DISPATCH_TIMEOUT_MS } from "../../dispatcher.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { relaySecretFile, writeRelaySecret } from "../../../relay/secret-file.js";
import { drainOutbox, outboxRoot, outboxStatus } from "../../outbox.js";
import { MessageDeduper } from "../inbound.js";
import {
  RELAY_CAPABILITIES_TIMEOUT_MS,
  RELAY_PLATFORM_ID,
  RELAY_SEND_TIMEOUT_MS,
  runRelayInbound,
  sendConfiguredRelay,
  sendRelay,
} from "../relay.js";

const notificationConfig = vi.hoisted(() => ({ current: null as unknown }));
// The factory must not load the real config.js. The real module imports platforms/registry, which imports builtin, which
// imports relay: relay would then bind the real getNotificationConfig while this factory is still pending, and the
// adapter would never see notificationConfig. Only getNotificationConfig is needed by the send path under test.
vi.mock("../../config.js", () => ({ getNotificationConfig: () => notificationConfig.current }));
// queueDelivery starts a detached drain process. The test drains the queue itself, through the connector stub.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, spawn: () => ({ on: () => {}, unref: () => {} }) };
});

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

describe("relay send through the configured adapter", () => {
  const saved = { home: process.env.OMC_HOME, outbox: process.env.OMC_NOTIFY_OUTBOX };

  beforeEach(() => {
    process.env.OMC_HOME = dir;
    process.env.OMC_NOTIFY_OUTBOX = "1";
    notificationConfig.current = { adapters: { relay: { url: BASE, platform: "telegram", target: "42" } } };
    writeRelaySecret(relaySecretFile(), SECRET);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (saved.home === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved.home;
    if (saved.outbox === undefined) delete process.env.OMC_NOTIFY_OUTBOX;
    else process.env.OMC_NOTIFY_OUTBOX = saved.outbox;
    notificationConfig.current = null;
  });

  it("retries a send whose reply was lost from the outbox with the same key, and the platform gets one message", async () => {
    const delivered = new Set<string>();
    const texts: string[] = [];
    const attempts: Array<{ url: string; key: unknown; requestId: string; authorization: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        const body = JSON.parse(String(init.body)) as { text: string; idempotency_key?: unknown };
        attempts.push({ url, key: body.idempotency_key, requestId: headers["X-Request-ID"] ?? "", authorization: headers.Authorization ?? "" });
        // The connector refuses a send without a key, as the real one does.
        if (typeof body.idempotency_key !== "string") return jsonResponse(400, { error: "idempotency_key is required" });
        if (!delivered.has(body.idempotency_key)) {
          delivered.add(body.idempotency_key);
          texts.push(body.text);
          // The platform took the message, but the answer to the first request is lost on the way back.
          if (attempts.length === 1) throw new TypeError("fetch failed");
        }
        return jsonResponse(200, { success: true, message_id: "77" });
      }),
    );

    const first = await sendConfiguredRelay(payload());
    expect(first).toEqual({ platform: RELAY_PLATFORM_ID, success: false, error: expect.stringContaining("queued for retry"), queued: true });
    expect(outboxStatus().queued).toBe(1);
    // The queued copy names its session, so a drain can drop it once that session is off-record.
    const queue = join(outboxRoot(), readdirSync(outboxRoot()).filter((name) => name.endsWith(".json"))[0]);
    expect((JSON.parse(readFileSync(queue, "utf-8")) as { sessionIds: string[] }).sessionIds).toContain("s1");

    expect(await drainOutbox()).toMatchObject({ sent: 1, pending: 0, corrupt: 0 });
    expect(outboxStatus().queued).toBe(0);

    expect(attempts.map((attempt) => attempt.url)).toEqual([`${BASE}/relay/send`, `${BASE}/relay/send`]);
    expect(typeof attempts[0].key).toBe("string");
    expect(attempts[1].key).toBe(attempts[0].key);
    // The outbox id is the X-Request-ID of every attempt, and it is the same key.
    expect(attempts.map((attempt) => attempt.requestId)).toEqual([attempts[0].key, attempts[0].key]);
    expect(attempts[1].authorization).toBe(`Bearer ${SECRET}`);
    expect(texts).toEqual(["Session is idle"]);
  });
});

describe("relay request budget", () => {
  it("gives up on a connector that never answers within the dispatcher's overall limit", async () => {
    const requests: string[] = [];
    // Accepts connections and never answers.
    const server = createServer((req) => {
      requests.push(req.url ?? "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const started = Date.now();
      const result = await sendRelay(payload({ event: "approval-request", message: "Approve the deploy?" }), {
        config: { url: `http://127.0.0.1:${port}`, platform: "telegram" },
        secret: SECRET,
        idempotencyKey: "silent-1",
      });
      const elapsed = Date.now() - started;
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/timeout/i);
      expect(requests).toEqual(["/relay/capabilities", "/relay/send"]);
      // The capabilities lookup and the send, and one second of slack for scheduling.
      expect(elapsed).toBeLessThan(RELAY_CAPABILITIES_TIMEOUT_MS + RELAY_SEND_TIMEOUT_MS + 1_000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, DISPATCH_TIMEOUT_MS + 10_000);

  it("keeps the capabilities lookup and the send inside the dispatcher's overall limit", () => {
    expect(RELAY_CAPABILITIES_TIMEOUT_MS + RELAY_SEND_TIMEOUT_MS).toBeLessThan(DISPATCH_TIMEOUT_MS);
  });
});

describe("relay refusal", () => {
  const saved = { home: process.env.OMC_HOME, outbox: process.env.OMC_NOTIFY_OUTBOX };

  beforeEach(() => {
    process.env.OMC_HOME = dir;
    process.env.OMC_NOTIFY_OUTBOX = "1";
  });

  afterEach(() => {
    if (saved.home === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved.home;
    if (saved.outbox === undefined) delete process.env.OMC_NOTIFY_OUTBOX;
    else process.env.OMC_NOTIFY_OUTBOX = saved.outbox;
    vi.unstubAllGlobals();
  });

  it("shows the connector's reason for a 400 and does not queue the send for retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(400, { success: false, error: "target 999 is not the telegram chat of this connector; replies there would not be read" }),
      ),
    );
    // The secret file is given, so a queued send would be in the outbox: a 400 must not be there.
    const result = await sendRelay(payload(), {
      config: { url: BASE, platform: "telegram", target: "999" },
      secret: SECRET,
      idempotencyKey: "refused-1",
      secretFile: join(dir, "secret.json"),
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("is not the telegram chat of this connector");
    expect(result.error).not.toContain("queued for retry");
    expect(outboxStatus().queued).toBe(0);
  });
});

describe("relay inbound message ids", () => {
  it("keeps a reply from a new buffer whose sequence number an earlier buffer already used", async () => {
    const responses: Array<{ buffer: string; messages: Array<Record<string, unknown>> }> = [
      { buffer: "old", messages: [{ seq: 1, platform: "telegram", chat: "42", sender: "alice", sender_id: "7", text: "from the old buffer" }] },
      { buffer: "new", messages: [] },
      { buffer: "new", messages: [{ seq: 1, platform: "telegram", chat: "42", sender: "alice", sender_id: "7", text: "from the new buffer" }] },
    ];
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      const next = responses.shift();
      if (next === undefined) {
        controller.abort();
        return jsonResponse(200, { messages: [], buffer: "new" });
      }
      return jsonResponse(200, next);
    });
    // The reply listener keys its deduper by platform and message id, for 20 minutes.
    const deduper = new MessageDeduper();
    const accepted: string[] = [];
    await runRelayInbound({
      config: { url: BASE },
      secret: SECRET,
      onMessage: (message) => {
        const key = `${message.platform}:${message.messageId}`;
        if (deduper.has(key)) return;
        deduper.remember(key);
        accepted.push(message.text);
      },
      signal: controller.signal,
      log: () => {},
      cursorFile: join(dir, "dedupe-cursor.json"),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });
    expect(accepted).toEqual(["from the old buffer", "from the new buffer"]);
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

describe("relay send confirmation and queue", () => {
  const saved = { home: process.env.OMC_HOME, outbox: process.env.OMC_NOTIFY_OUTBOX };
  const portal = () => new Response("<html>sign in</html>", { status: 200 });
  let secretFile: string;

  beforeEach(() => {
    process.env.OMC_HOME = dir;
    process.env.OMC_NOTIFY_OUTBOX = "1";
    secretFile = join(dir, "secret.json");
    writeRelaySecret(secretFile, SECRET);
  });

  afterEach(() => {
    if (saved.home === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved.home;
    if (saved.outbox === undefined) delete process.env.OMC_NOTIFY_OUTBOX;
    else process.env.OMC_NOTIFY_OUTBOX = saved.outbox;
  });

  const send = () =>
    sendRelay(payload(), {
      config: { url: BASE },
      secret: SECRET,
      secretFile,
      fetchImpl: vi.fn(async () => portal()) as unknown as typeof fetch,
    });

  it("treats a 2xx without the connector's confirmation as failed, at the send and at the drain", async () => {
    expect(await send()).toMatchObject({ success: false, error: expect.stringContaining("queued for retry") });
    const fetchImpl = vi.fn(async () => portal()) as unknown as typeof fetch;
    expect(await drainOutbox({ fetchImpl })).toMatchObject({ sent: 0, pending: 1 });
    expect(outboxStatus().queued).toBe(1);
  });

  it("does not report a retry when the outbox cannot be written", async () => {
    mkdirSync(dirname(outboxRoot()), { recursive: true });
    writeFileSync(outboxRoot(), "");
    const result = await send();
    expect(result.error).toContain("the retry could not be queued");
    expect(result.error).not.toContain("queued for retry");
  });

  it("sets aside a queued entry whose bearerFile is not a path", async () => {
    await send();
    const file = join(outboxRoot(), readdirSync(outboxRoot()).filter((name) => name.endsWith(".json"))[0]);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf-8")), bearerFile: 5 }));
    const fetchImpl = vi.fn();
    expect(await drainOutbox({ fetchImpl: fetchImpl as unknown as typeof fetch })).toMatchObject({ sent: 0, corrupt: 1 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
