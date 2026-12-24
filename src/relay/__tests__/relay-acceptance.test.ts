/**
 * Relay acceptance: the agent holds no platform token. It enrolls with the connector, sends a session notice through the
 * connector, the user replies to that message on the platform, and the reply reaches the agent with the id of the
 * message it answers. The second enrollment with the same token is refused and leaves the secret file unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { InboundMessage } from "../../notifications/inbound-router.js";
import { readRelaySecret, runRelayInbound, sendRelay } from "../../notifications/platforms/relay.js";
import { createRelayConnector, type ConnectorSenders, type RelayConnector } from "../connector.js";
import { enrollRelay } from "../enroll.js";
import { telegramRecord } from "../sources.js";

const BOT_TOKEN = "111:connector-only-token";

let dir: string;
let connector: RelayConnector | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-accept-"));
});

afterEach(async () => {
  await connector?.stop();
  connector = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("relay connector acceptance", () => {
  it("sends the idle notice without an agent-side token, and delivers the platform reply with its reply target", async () => {
    const telegram = vi.fn(async (_config: unknown, _message: unknown) => ({ platform: "telegram", success: true, messageId: "77" }));
    const senders = { telegram, discord: vi.fn(), slack: vi.fn() } as unknown as ConnectorSenders;
    connector = await createRelayConnector({
      platforms: { telegram: { enabled: true, botToken: BOT_TOKEN, chatId: "42" } },
      stateDir: join(dir, "connector"),
      enrollToken: "enroll-once",
      senders,
    });
    await connector.listen("127.0.0.1", 0);
    const url = `http://127.0.0.1:${(connector.server.address() as AddressInfo).port}`;

    const secretFile = join(dir, "agent", "relay-secret.json");
    const enrolled = await enrollRelay({ url, token: "enroll-once", secretFile });
    expect(enrolled).toEqual({ enrolled: true, status: 200 });
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(secretFile, "utf-8")).not.toContain(BOT_TOKEN);

    const secret = readRelaySecret(secretFile);
    expect(secret).toBeDefined();
    const sent = await sendRelay(
      { event: "session-idle", sessionId: "s1", message: "Session is idle", timestamp: "2026-12-18T00:00:00.000Z" } as never,
      { config: { url, platform: "telegram" }, secret: secret!, idempotencyKey: "idle-1" },
    );
    expect(sent).toMatchObject({ success: true, messageId: "77" });
    expect(telegram.mock.calls[0][0]).toMatchObject({ botToken: BOT_TOKEN, chatId: "42" });

    const reply = telegramRecord(
      {
        update_id: 500,
        message: { message_id: 90, chat: { id: 42 }, from: { id: 7, username: "alice" }, text: "go ahead", reply_to_message: { message_id: 77 } },
      },
      "42",
    );
    expect(reply).not.toBeNull();
    connector.buffer.append(reply!);

    const received: InboundMessage[] = [];
    const controller = new AbortController();
    await runRelayInbound({
      config: { url },
      secret: secret!,
      onMessage: (message) => {
        received.push(message);
        controller.abort();
      },
      signal: controller.signal,
      log: () => {},
      cursorFile: join(dir, "agent", "cursor.json"),
      sleep: async () => {},
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ platform: "relay", replyTo: "77", text: "go ahead", senderId: "7", sender: "alice" });
  });

  it("refuses a second enrollment with the same token and leaves the agent secret file unchanged", async () => {
    connector = await createRelayConnector({
      platforms: {},
      stateDir: join(dir, "connector"),
      enrollToken: "enroll-twice",
      senders: { telegram: vi.fn(), discord: vi.fn(), slack: vi.fn() } as unknown as ConnectorSenders,
    });
    await connector.listen("127.0.0.1", 0);
    const url = `http://127.0.0.1:${(connector.server.address() as AddressInfo).port}`;
    const secretFile = join(dir, "agent", "relay-secret.json");

    expect(await enrollRelay({ url, token: "enroll-twice", secretFile })).toEqual({ enrolled: true, status: 200 });
    const before = readFileSync(secretFile, "utf-8");
    expect(await enrollRelay({ url, token: "enroll-twice", secretFile })).toEqual({ enrolled: false, status: 403 });
    expect(readFileSync(secretFile, "utf-8")).toBe(before);
  });

  it("turns a Telegram reply that the connector's source reads into a buffer record, through startSources", async () => {
    let polls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!url.startsWith(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates`)) throw new Error(`unexpected request ${url}`);
        polls += 1;
        // The first poll carries the reply; later polls answer empty after a short pause, so the source loop does not spin.
        if (polls > 1) await new Promise((resolve) => setTimeout(resolve, 10));
        const update = {
          update_id: 501,
          message: { message_id: 91, chat: { id: 42 }, from: { id: 7, username: "alice" }, text: "go ahead", reply_to_message: { message_id: 77 } },
        };
        return new Response(JSON.stringify({ ok: true, result: polls === 1 ? [update] : [] }), { status: 200 });
      }),
    );
    try {
      const relay = await createRelayConnector({
        platforms: { telegram: { enabled: true, botToken: BOT_TOKEN, chatId: "42" } },
        stateDir: join(dir, "connector"),
        senders: { telegram: vi.fn(), discord: vi.fn(), slack: vi.fn() } as unknown as ConnectorSenders,
      });
      connector = relay;
      const controller = new AbortController();
      const running = relay.startSources(controller.signal, () => {});
      await vi.waitFor(() => expect(relay.buffer.after(0, 10)).toHaveLength(1));
      controller.abort();
      await running;
      expect(relay.buffer.after(0, 10)).toMatchObject([
        { seq: 1, platform: "telegram", chat: "42", reply_to_message_id: "77", sender: "alice", sender_id: "7", text: "go ahead" },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
