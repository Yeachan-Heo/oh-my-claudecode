import { getEventListeners } from "node:events";
import { connect as connectTcp, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runClickClackInbound } from "../platforms/clickclack.js";
import { nip04Encrypt, schnorrPublicKey, signNostrEvent } from "../platforms/nostr-crypto.js";
import { NOSTR_IDLE_TIMEOUT_MS, runNostrInbound } from "../platforms/nostr.js";
import { openWebSocket } from "../platforms/ws-client.js";
import { startFakeWsServer, type FakeWsServer } from "./platforms/ws-fake.js";

/** Matches RETRY_MS in clickclack.ts and nostr.ts. */
const RETRY_MS = 5000;
/** Matches CLOSE_GRACE_MS in ws-client.ts. */
const CLOSE_GRACE_MS = 1000;
const IDLE_MS = 1000;
/** First byte of a masked ping frame with FIN set: 0x80 | opcode 0x9. */
const PING_FIRST_BYTE = 0x89;
const aliceSecret = Buffer.from("11".repeat(32), "hex");
const alicePub = schnorrPublicKey(aliceSecret).toString("hex");
const bobSecret = Buffer.from("22".repeat(32), "hex");
const bobPub = schnorrPublicKey(bobSecret).toString("hex");

const realSetTimeout = globalThis.setTimeout;

/** Polls on the real clock, which the fake timers leave alone: the test's own waits must not stall. */
async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = performance.now();
  while (!check()) {
    if (performance.now() - started > timeoutMs) throw new Error("condition not met in time");
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
}

/** Records every chunk written to each socket the client opens; the sockets themselves are real. */
function recordingConnect(): { connect: (host: string, port: number) => Socket; sockets: Socket[]; writes: Buffer[] } {
  const sockets: Socket[] = [];
  const writes: Buffer[] = [];
  const connect = (host: string, port: number): Socket => {
    const socket = connectTcp({ host, port });
    const write = socket.write.bind(socket) as unknown as (...args: unknown[]) => boolean;
    socket.write = ((...args: unknown[]) => {
      writes.push(Buffer.from(args[0] as string | Buffer));
      return write(...args);
    }) as unknown as Socket["write"];
    sockets.push(socket);
    return socket;
  };
  return { connect, sockets, writes };
}

function pingCount(writes: Buffer[]): number {
  return writes.filter((chunk) => chunk[0] === PING_FIRST_BYTE).length;
}

const closables: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(closables.splice(0).map((item) => item.close()));
});

describe("ws-client liveness", () => {
  it("removes the abort listener of each closed connection and of each retry wait (ClickClack)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let accepted = 0;
    // A server that accepts and drops at once: every attempt ends before the handshake, so the adapter waits to retry.
    const tcp = createTcpServer((socket) => {
      accepted += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", () => resolve()));
    closables.push({ close: () => new Promise<void>((resolve) => tcp.close(() => resolve())) });
    const port = (tcp.address() as AddressInfo).port;

    const controller = new AbortController();
    const run = runClickClackInbound({
      settings: { baseUrl: `http://127.0.0.1:${port}`, token: "tok", workspace: "ws-1" },
      onMessage: () => undefined,
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: () => false,
    });

    // While the adapter waits to retry, only the wait's own listener may remain on the signal.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await until(() => accepted === attempt && vi.getTimerCount() === 1);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(RETRY_MS);
    }
    await until(() => accepted === 4 && vi.getTimerCount() === 1);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);

    controller.abort();
    await run;
  });

  it("pings a silent relay, drops it when the ping goes unanswered, and reconnects (Nostr)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const relay: FakeWsServer = await startFakeWsServer();
    closables.push(relay);
    const dial = recordingConnect();

    const controller = new AbortController();
    const run = runNostrInbound({
      settings: { secretKey: bobSecret, relays: [relay.url] },
      onMessage: () => undefined,
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: () => false,
      connect: dial.connect,
    });
    // The relay takes the subscription and then says nothing.
    await until(() => relay.connections.length === 1 && relay.connections[0].received.length === 1);

    await vi.advanceTimersByTimeAsync(NOSTR_IDLE_TIMEOUT_MS);
    expect(pingCount(dial.writes)).toBe(1);
    expect(dial.sockets[0].destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(NOSTR_IDLE_TIMEOUT_MS);
    expect(dial.sockets[0].destroyed).toBe(true);

    await until(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await until(() => relay.connections.length === 2);

    controller.abort();
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    await run;
  });

  it("resumes from the relay's last data, so a message sent during the break arrives once (Nostr)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.UTC(2026, 11, 31, 12, 0, 0);
    vi.setSystemTime(start);
    const startSec = start / 1000;
    const dm = (text: string, createdAt: number): string =>
      JSON.stringify([
        "EVENT",
        "omc-dm",
        signNostrEvent({ created_at: createdAt, kind: 4, tags: [["p", bobPub]], content: nip04Encrypt(text, aliceSecret, bobPub) }, aliceSecret),
      ]);
    let requests = 0;
    const relay = await startFakeWsServer({
      onFrame: (connection, text) => {
        if (!text.startsWith('["REQ"')) return;
        requests += 1;
        if (requests === 1) {
          connection.send(JSON.stringify(["EOSE", "omc-dm"]));
          connection.send(dm("before the break", startSec));
          return;
        }
        // The message from the break arrives twice, as a relay may repeat it: the same event, so the same id.
        // The live one comes after. Each dm() call encrypts with a new IV, so a second call would be a second event.
        const inBreak = dm("in the break", startSec + 30);
        connection.send(inBreak);
        connection.send(inBreak);
        connection.send(JSON.stringify(["EOSE", "omc-dm"]));
        connection.send(dm("after the resume", startSec + 130));
      },
    });
    closables.push(relay);
    const dial = recordingConnect();
    const received: string[] = [];
    const controller = new AbortController();
    const run = runNostrInbound({
      settings: { secretKey: bobSecret, relays: [relay.url] },
      onMessage: (message) => {
        received.push(message.text);
      },
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: (senderId) => senderId === alicePub,
      connect: dial.connect,
    });

    await until(() => received.length === 1);
    // The relay goes silent: a ping after one idle period, then the socket is dropped after the next.
    await vi.advanceTimersByTimeAsync(NOSTR_IDLE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(NOSTR_IDLE_TIMEOUT_MS);
    await until(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await until(() => relay.connections.length === 2 && received.length === 3);

    // Resumed from the last data (start), not from the reconnect (start + 125 s): the break is covered.
    const resumed = JSON.parse(relay.connections[1].received[0]) as unknown[];
    expect(resumed[2]).toMatchObject({ kinds: [4], since: startSec - 60 });
    expect(received).toEqual(["before the break", "in the break", "after the resume"]);

    controller.abort();
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    await run;
  });

  it("restarts the silence clock on any data from the peer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const relay = await startFakeWsServer();
    closables.push(relay);
    const dial = recordingConnect();
    const got: string[] = [];
    const client = await openWebSocket({
      url: relay.url,
      connect: dial.connect,
      idleTimeoutMs: IDLE_MS,
      onMessage: (text) => got.push(text),
    });

    await vi.advanceTimersByTimeAsync(IDLE_MS - 100);
    relay.connections[0].send("tick");
    await until(() => got.length === 1);

    await vi.advanceTimersByTimeAsync(IDLE_MS - 100);
    expect(pingCount(dial.writes)).toBe(0);
    expect(dial.sockets[0].destroyed).toBe(false);
    client.close();
  });

  it("never probes a connection that sets no idle timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const relay = await startFakeWsServer();
    closables.push(relay);
    const dial = recordingConnect();
    const client = await openWebSocket({ url: relay.url, connect: dial.connect });

    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    expect(pingCount(dial.writes)).toBe(0);
    expect(dial.sockets[0].destroyed).toBe(false);
    client.close();
  });

  it("drops a peer that never answers the handshake when the idle timeout passes, with no ping (ws-client)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A TCP server that accepts and then says nothing: the upgrade response never comes.
    const peers: Socket[] = [];
    const silent = createTcpServer((socket) => {
      peers.push(socket);
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", () => resolve()));
    closables.push({
      close: () =>
        new Promise<void>((resolve) => {
          for (const peer of peers) peer.destroy();
          silent.close(() => resolve());
        }),
    });
    const port = (silent.address() as AddressInfo).port;
    const dial = recordingConnect();
    const outcome = openWebSocket({ url: `ws://127.0.0.1:${port}/`, connect: dial.connect, idleTimeoutMs: IDLE_MS }).then(
      () => "opened",
      (error: unknown) => String(error),
    );

    await vi.advanceTimersByTimeAsync(IDLE_MS - 100);
    expect(dial.sockets[0].destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(dial.sockets[0].destroyed).toBe(true);
    expect(pingCount(dial.writes)).toBe(0);
    expect(await outcome).toContain("connection closed before the WebSocket handshake");
  });
});
