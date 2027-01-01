import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import {
  nip04Decrypt,
  nip04Encrypt,
  nostrEventId,
  schnorrPublicKey,
  schnorrSign,
  schnorrVerify,
  signNostrEvent,
  verifyNostrEvent,
  type NostrEvent,
} from "../../platforms/nostr-crypto.js";
import { nostrInbound, runNostrInbound, sendNostr } from "../../platforms/nostr.js";
import {
  qqBotInbound,
  runQqBotInbound,
  sendQqBot,
} from "../../platforms/qqbot.js";
import { startFakeWsServer, waitFor, type FakeWsServer } from "./ws-fake.js";

const aliceSecret = Buffer.from("11".repeat(32), "hex");
const bobSecret = Buffer.from("22".repeat(32), "hex");
const carolSecret = Buffer.from("33".repeat(32), "hex");
const alicePub = schnorrPublicKey(aliceSecret).toString("hex");
const bobPub = schnorrPublicKey(bobSecret).toString("hex");
const carolPub = schnorrPublicKey(carolSecret).toString("hex");

const servers: FakeWsServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("BIP-340 signatures", () => {
  it("matches test vector 0 and verifies it", () => {
    const secret = Buffer.from(`${"00".repeat(31)}03`, "hex");
    expect(schnorrPublicKey(secret).toString("hex")).toBe(
      "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    );
    const signature = schnorrSign(Buffer.alloc(32), secret, Buffer.alloc(32));
    expect(signature.toString("hex")).toBe(
      "e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0",
    );
    expect(schnorrVerify(Buffer.alloc(32), Buffer.from("f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9", "hex"), signature)).toBe(true);
  });

  it("rejects a signature over another message", () => {
    const signature = schnorrSign(Buffer.alloc(32, 1), aliceSecret);
    expect(schnorrVerify(Buffer.alloc(32, 1), Buffer.from(alicePub, "hex"), signature)).toBe(true);
    expect(schnorrVerify(Buffer.alloc(32, 2), Buffer.from(alicePub, "hex"), signature)).toBe(false);
  });
});

describe("NIP-04 and events", () => {
  it("encrypts for the recipient, and only the recipient's key decrypts", () => {
    const content = nip04Encrypt("secret words", aliceSecret, bobPub);
    expect(content).toMatch(/\?iv=/);
    expect(content).not.toContain("secret words");
    expect(nip04Decrypt(content, bobSecret, alicePub)).toBe("secret words");
    const attempt = (() => {
      try {
        return nip04Decrypt(content, carolSecret, alicePub);
      } catch {
        return null;
      }
    })();
    expect(attempt).not.toBe("secret words");
  });

  it("signs an event so that it verifies, and a changed event does not", () => {
    const event = signNostrEvent({ created_at: 1700000000, kind: 1, tags: [], content: "x" }, aliceSecret);
    expect(event.id).toBe(nostrEventId(event));
    expect(verifyNostrEvent(event)).toBe(true);
    expect(verifyNostrEvent({ ...event, content: "y" })).toBe(false);
  });

  it("accepts a direct message addressed to us and drops one addressed to someone else or altered", () => {
    const content = nip04Encrypt("hello nostr", aliceSecret, bobPub);
    const event = signNostrEvent({ created_at: 1700000000, kind: 4, tags: [["p", bobPub]], content }, aliceSecret);
    const frame = JSON.stringify(["EVENT", "sub", event]);
    expect(nostrInbound(frame, bobPub, bobSecret)?.message).toEqual<InboundMessage>({
      platform: "nostr",
      chat: alicePub,
      senderId: alicePub,
      sender: alicePub.slice(0, 12),
      messageId: event.id,
      text: "hello nostr",
    });
    const forCarol = signNostrEvent({ created_at: 1700000000, kind: 4, tags: [["p", carolPub]], content }, aliceSecret);
    expect(nostrInbound(JSON.stringify(["EVENT", "sub", forCarol]), bobPub, bobSecret)).toBeNull();
    const altered: NostrEvent = { ...event, content: `${content}x` };
    expect(nostrInbound(JSON.stringify(["EVENT", "sub", altered]), bobPub, bobSecret)).toBeNull();
  });
});

describe("nostr relay adapter", () => {
  it("subscribes to direct messages and delivers one from an allowed key", async () => {
    const relay = await startFakeWsServer({
      onConnect: (connection) => {
        const fromAlice = signNostrEvent(
          { created_at: Math.floor(Date.now() / 1000), kind: 4, tags: [["p", bobPub]], content: nip04Encrypt("hi bob", aliceSecret, bobPub) },
          aliceSecret,
        );
        const fromCarol = signNostrEvent(
          { created_at: Math.floor(Date.now() / 1000), kind: 4, tags: [["p", bobPub]], content: nip04Encrypt("spam", carolSecret, bobPub) },
          carolSecret,
        );
        connection.send(JSON.stringify(["EVENT", "omc-dm", fromCarol]));
        connection.send(JSON.stringify(["EVENT", "omc-dm", fromAlice]));
      },
    });
    servers.push(relay);
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runNostrInbound({
      settings: { secretKey: bobSecret, relays: [relay.url] },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: (senderId) => senderId === alicePub,
    });
    await waitFor(() => received.length === 1 && relay.connections[0].received.length === 1);
    controller.abort();
    await run;
    expect(received.map((message) => message.text)).toEqual(["hi bob"]);
    const subscription = JSON.parse(relay.connections[0].received[0]) as unknown[];
    expect(subscription[0]).toBe("REQ");
    expect(subscription[2]).toMatchObject({ kinds: [4], "#p": [bobPub] });
  });

  it("publishes an encrypted, signed direct message and succeeds when a relay answers OK", async () => {
    const relay = await startFakeWsServer({
      onFrame: (connection, text) => {
        const parts = JSON.parse(text) as unknown[];
        if (parts[0] === "EVENT") {
          const event = parts[1] as NostrEvent;
          connection.send(JSON.stringify(["OK", event.id, true, ""]));
        }
      },
    });
    servers.push(relay);
    const env = {
      OMC_NOSTR_PRIVATE_KEY: aliceSecret.toString("hex"),
      OMC_NOSTR_RELAYS: relay.url,
      OMC_NOSTR_HOME_CHANNEL: bobPub,
    };
    const result = await sendNostr({ event: "session-stop", sessionId: "s", message: "reply to bob" } as never, env);
    expect(result).toEqual({ platform: "nostr", success: true });
    await waitFor(() => relay.connections[0].received.length === 1);
    const sent = JSON.parse(relay.connections[0].received[0]) as unknown[];
    expect(sent[0]).toBe("EVENT");
    const event = sent[1] as NostrEvent;
    expect(event).toMatchObject({ kind: 4, pubkey: alicePub, tags: [["p", bobPub]] });
    expect(verifyNostrEvent(event)).toBe(true);
    expect(nip04Decrypt(event.content, bobSecret, alicePub)).toBe("reply to bob");
  });

  it("drops a relay connection that is still in its handshake when publishing times out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const socket = new PassThrough();
      const sent = sendNostr(
        { event: "session-stop", sessionId: "s", message: "x" } as never,
        { OMC_NOSTR_PRIVATE_KEY: aliceSecret.toString("hex"), OMC_NOSTR_RELAYS: "ws://relay.test", OMC_NOSTR_HOME_CHANNEL: bobPub },
        () => socket as unknown as Socket,
      );
      await vi.advanceTimersByTimeAsync(9_999);
      expect(socket.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await sent).success).toBe(false);
      expect(socket.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when no relay accepts the message", async () => {
    const relay = await startFakeWsServer({
      onFrame: (connection, text) => {
        const parts = JSON.parse(text) as unknown[];
        const event = parts[1] as NostrEvent;
        connection.send(JSON.stringify(["OK", event.id, false, "blocked"]));
      },
    });
    servers.push(relay);
    const result = await sendNostr(
      { event: "session-stop", sessionId: "s", message: "x" } as never,
      { OMC_NOSTR_PRIVATE_KEY: aliceSecret.toString("hex"), OMC_NOSTR_RELAYS: relay.url, OMC_NOSTR_HOME_CHANNEL: bobPub },
    );
    expect(result.success).toBe(false);
  });

  it("reports the send as uncertain when a relay took the event and never answered OK", async () => {
    const relay = await startFakeWsServer();
    servers.push(relay);
    // Only the publish timeout is faked; the sockets are real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sent = sendNostr(
        { event: "session-stop", sessionId: "s", message: "x" } as never,
        { OMC_NOSTR_PRIVATE_KEY: aliceSecret.toString("hex"), OMC_NOSTR_RELAYS: relay.url, OMC_NOSTR_HOME_CHANNEL: bobPub },
      );
      for (let i = 0; i < 1000 && relay.connections[0]?.received.length !== 1; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(relay.connections[0]?.received).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await sent).toEqual({
        platform: "nostr",
        success: false,
        error: "no relay confirmed the message; it may still have been delivered",
        retry: { delivered: "unknown" },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("qqbot", () => {
  it("maps C2C and group @-message dispatches and strips the mention", () => {
    expect(
      qqBotInbound({ op: 0, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "m1", content: "hi", author: { user_openid: "u1" } } }),
    ).toEqual({ platform: "qqbot", chat: "c2c:u1", senderId: "u1", sender: "u1", messageId: "m1", text: "hi" });
    expect(
      qqBotInbound({
        op: 0,
        s: 2,
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "m2", content: "<@!999> ping", group_openid: "g1", author: { member_openid: "u2" } },
      }),
    ).toMatchObject({ chat: "group:g1", senderId: "u2", text: "ping" });
    expect(qqBotInbound({ op: 11 })).toBeNull();
  });

  it("identifies on the gateway and hands every dispatched message to the listener, unknown senders included", async () => {
    const gateway = await startFakeWsServer({
      onConnect: (connection) => connection.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } })),
      onFrame: (connection, text) => {
        const frame = JSON.parse(text) as { op: number };
        if (frame.op !== 2) return;
        connection.send(JSON.stringify({ op: 0, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "m1", content: "ok", author: { user_openid: "u-ok" } } }));
        connection.send(JSON.stringify({ op: 0, s: 2, t: "C2C_MESSAGE_CREATE", d: { id: "m2", content: "no", author: { user_openid: "u-no" } } }));
      },
    });
    servers.push(gateway);
    const tokenUrl = "https://bots.example/token";
    const fetchImpl = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target === tokenUrl) return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }), { status: 200 });
      if (target.endsWith("/gateway/bot")) return new Response(JSON.stringify({ url: gateway.url }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runQqBotInbound({
      settings: { appId: "app", clientSecret: "sec", tokenUrl, apiBase: "https://api.example" },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: () => undefined,
      fetchImpl,
    });
    await waitFor(() => received.length === 2);
    controller.abort();
    await run;
    expect(received.map((message) => [message.messageId, message.senderId])).toEqual([
      ["m1", "u-ok"],
      ["m2", "u-no"],
    ]);
    const identify = JSON.parse(gateway.connections[0].received[0]) as { op: number; d: { token: string; intents: number } };
    expect(identify.op).toBe(2);
    expect(identify.d.token).toBe("QQBot tok");
    expect(identify.d.intents).toBe(1 << 25);
  });

  it("sends to a C2C or group conversation with the access token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/token")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }), { status: 200 });
      calls.push({ url: target, init: init ?? {} });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const base = {
      OMC_QQBOT_APP_ID: "app",
      OMC_QQBOT_CLIENT_SECRET: "sec",
      OMC_QQBOT_TOKEN_URL: "https://bots.example/token",
      OMC_QQBOT_API_BASE: "https://api.example/",
    };
    const c2c = await sendQqBot({ event: "session-stop", sessionId: "s", message: "hi" } as never, { ...base, OMC_QQBOT_HOME_CHANNEL: "c2c:u1" }, fetchImpl);
    expect(c2c.success).toBe(true);
    expect(calls[0].url).toBe("https://api.example/v2/users/u1/messages");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("QQBot tok");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ content: "hi", msg_type: 0 });
    const group = await sendQqBot({ event: "session-stop", sessionId: "s", message: "yo" } as never, { ...base, OMC_QQBOT_HOME_CHANNEL: "group:g1" }, fetchImpl);
    expect(group.success).toBe(true);
    expect(calls[1].url).toBe("https://api.example/v2/groups/g1/messages");
  });
});
