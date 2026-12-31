import { getEventListeners } from "node:events";
import { connect as connectTcp, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runClickClackInbound } from "../platforms/clickclack.js";
import { NOSTR_IDLE_TIMEOUT_MS, runNostrInbound } from "../platforms/nostr.js";
import { openWebSocket } from "../platforms/ws-client.js";
import { startFakeWsServer, type FakeWsServer } from "./platforms/ws-fake.js";

/** Matches RETRY_MS in clickclack.ts and nostr.ts. */
const RETRY_MS = 5000;
const IDLE_MS = 1000;
/** First byte of a masked ping frame with FIN set: 0x80 | opcode 0x9. */
const PING_FIRST_BYTE = 0x89;
const bobSecret = Buffer.from("22".repeat(32), "hex");

const realSetTimeout = globalThis.setTimeout;

/** Polls on the real clock: the fake clock would stall the test's own waits. */
async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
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
});
