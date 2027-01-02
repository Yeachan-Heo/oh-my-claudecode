import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import {
  runWhatsAppInbound,
  sendWhatsApp,
  whatsAppInbound,
  whatsAppReconnectDelay,
  type BaileysModule,
  type BaileysSocket,
} from "../../platforms/whatsapp.js";
import {
  runZaloPersonalInbound,
  sendZaloPersonal,
  zaloPersonalInbound,
  zaloPersonalSettings,
  type ZcaModule,
} from "../../platforms/zalo-personal.js";
import { writePairingQr } from "../../platforms/pairing-qr.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "unofficial-libs-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const noop = (): void => undefined;
/** Stands in for the QR drawing, so a test sees which code was drawn. */
const drawQr = async (data: string): Promise<string> => `drawn:${data}`;

describe("whatsapp inbound mapping", () => {
  it("maps a text message from another account and strips the device suffix from the sender", () => {
    expect(
      whatsAppInbound({
        key: { remoteJid: "15550001@s.whatsapp.net", fromMe: false, id: "W1" },
        message: { conversation: " hello " },
        pushName: "Ann",
      }),
    ).toEqual({ platform: "whatsapp", chat: "15550001@s.whatsapp.net", senderId: "15550001@s.whatsapp.net", sender: "Ann", messageId: "W1", text: "hello" });
    expect(
      whatsAppInbound({
        key: { remoteJid: "15550002:7@s.whatsapp.net", fromMe: false, id: "W2" },
        message: { extendedTextMessage: { text: "direct text" } },
      })?.senderId,
    ).toBe("15550002@s.whatsapp.net");
  });

  it("maps a message from a privacy-identifier chat (lid) and strips the device suffix from its sender", () => {
    expect(
      whatsAppInbound({
        key: { remoteJid: "123:4@lid", fromMe: false, id: "W6" },
        message: { conversation: "hi" },
        pushName: "Bo",
      }),
    ).toEqual({ platform: "whatsapp", chat: "123:4@lid", senderId: "123@lid", sender: "Bo", messageId: "W6", text: "hi" });
  });

  it("maps messages from hosted chats (@hosted and @hosted.lid) as one-to-one chats", () => {
    expect(whatsAppInbound({ key: { remoteJid: "15550003@hosted", fromMe: false, id: "W10" }, message: { conversation: "a" } })?.senderId).toBe(
      "15550003@hosted",
    );
    expect(
      whatsAppInbound({ key: { remoteJid: "15550004:2@hosted.lid", fromMe: false, id: "W11" }, message: { conversation: "b" } })?.senderId,
    ).toBe("15550004@hosted.lid");
  });

  it("drops own messages, non-text content and empty text", () => {
    expect(whatsAppInbound({ key: { remoteJid: "a@s.whatsapp.net", fromMe: true, id: "W3" }, message: { conversation: "mine" } })).toBeNull();
    expect(whatsAppInbound({ key: { remoteJid: "a@s.whatsapp.net", fromMe: false, id: "W4" }, message: { imageMessage: {} } } as never)).toBeNull();
    expect(whatsAppInbound({ key: { remoteJid: "a@s.whatsapp.net", fromMe: false, id: "W5" }, message: { conversation: "  " } })).toBeNull();
  });
});

interface FakeSocket extends BaileysSocket {
  /** Listeners the adapter attached to this socket, by event. */
  listeners: Map<string, Array<(payload: unknown) => void>>;
  ended: number;
  /** Delivers a Baileys event to the listeners currently attached to this socket. */
  emit(event: string, payload: unknown): void;
}

interface FakeBaileys {
  module: BaileysModule;
  /** Every socket the adapter opened, in order. */
  sockets: FakeSocket[];
  sent: Array<{ jid: string; content: { text: string } }>;
}

function fakeBaileys(options: { autoOpen?: boolean; saveCreds?: () => Promise<void> } = {}): FakeBaileys {
  const sockets: FakeSocket[] = [];
  const sent: FakeBaileys["sent"] = [];
  const module: BaileysModule = {
    makeWASocket: () => {
      const listeners = new Map<string, Array<(payload: unknown) => void>>();
      const socket: FakeSocket = {
        listeners,
        ended: 0,
        ev: {
          on: (event, listener) => {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
            // A connection opens after the listener is attached, as Baileys reports it.
            if (event === "connection.update" && options.autoOpen) queueMicrotask(() => listener({ connection: "open" }));
          },
          removeAllListeners: (event) => {
            listeners.delete(event);
          },
        },
        sendMessage: async (jid, content) => {
          sent.push({ jid, content });
          return {};
        },
        end: () => {
          socket.ended++;
        },
        emit: (event, payload) => {
          for (const listener of listeners.get(event) ?? []) listener(payload);
        },
      };
      sockets.push(socket);
      return socket;
    },
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: options.saveCreds ?? (async () => undefined) }),
    DisconnectReason: { loggedOut: 401, restartRequired: 515, connectionReplaced: 440, forbidden: 403, multideviceMismatch: 411 },
  };
  return { module, sockets, sent };
}

describe("whatsapp over Baileys (fake module)", () => {
  it("hands every text message from a notify upsert to the listener, unknown senders included, and ignores other upsert types", async () => {
    const fake = fakeBaileys();
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: dir, homeChannel: undefined },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const socket = fake.sockets[0];
    socket.emit("messages.upsert", {
      type: "append",
      messages: [{ key: { remoteJid: "15550001@s.whatsapp.net", fromMe: false, id: "old" }, message: { conversation: "old" } }],
    });
    socket.emit("messages.upsert", {
      type: "notify",
      messages: [
        { key: { remoteJid: "15550001@s.whatsapp.net", fromMe: false, id: "n1" }, message: { conversation: "hi" } },
        { key: { remoteJid: "15559999@s.whatsapp.net", fromMe: false, id: "n2" }, message: { conversation: "spam" } },
      ],
    });
    expect(received.map((message) => [message.messageId, message.senderId])).toEqual([
      ["n1", "15550001@s.whatsapp.net"],
      ["n2", "15559999@s.whatsapp.net"],
    ]);
    controller.abort();
    await run;
    expect(socket.ended).toBe(1);
  });

  it("draws the pairing code to an owner-only file, logs its path, removes it when the connection opens and closes the socket on abort", async () => {
    const authDir = join(dir, "wa-qr");
    const fake = fakeBaileys();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir, homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
      renderQr: drawQr,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const socket = fake.sockets[0];
    const file = join(authDir, "pairing-qr.txt");
    socket.emit("connection.update", { qr: "2@pairing-ref" });
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));
    expect(readFileSync(file, "utf-8")).toBe("drawn:2@pairing-ref");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(authDir).mode & 0o777).toBe(0o700);
    expect(logs.some((line) => line.includes(file))).toBe(true);
    expect(logs.some((line) => line.includes("2@pairing-ref"))).toBe(false);
    socket.emit("connection.update", { connection: "open" });
    expect(existsSync(file)).toBe(false);
    controller.abort();
    await run;
    expect(socket.ended).toBe(1);
    expect(socket.listeners.size).toBe(0);
  });

  it("sends one text to the home chat and closes the socket", async () => {
    const fake = fakeBaileys({ autoOpen: true });
    const env = { OMC_WHATSAPP_AUTH_DIR: dir, OMC_WHATSAPP_HOME_CHANNEL: "15550001@s.whatsapp.net" };
    const result = await sendWhatsApp({ event: "session-stop", sessionId: "s", message: "done" } as never, env, async () => fake.module);
    expect(result).toEqual({ platform: "whatsapp", success: true });
    expect(fake.sent).toEqual([{ jid: "15550001@s.whatsapp.net", content: { text: "done" } }]);
    expect(fake.sockets[0].ended).toBe(1);
  });

  it("sends a text longer than 4096 characters as messages of at most 4096 characters", async () => {
    const fake = fakeBaileys({ autoOpen: true });
    const env = { OMC_WHATSAPP_AUTH_DIR: dir, OMC_WHATSAPP_HOME_CHANNEL: "15550001@s.whatsapp.net" };
    const result = await sendWhatsApp({ event: "session-stop", sessionId: "s", message: "a".repeat(5000) } as never, env, async () => fake.module);
    expect(result).toEqual({ platform: "whatsapp", success: true });
    expect(fake.sent.map((item) => item.content.text.length)).toEqual([4096, 904]);
  });

  it("reports a clear error when the package cannot be loaded", async () => {
    const env = { OMC_WHATSAPP_AUTH_DIR: dir, OMC_WHATSAPP_HOME_CHANNEL: "15550001@s.whatsapp.net" };
    const result = await sendWhatsApp(
      { event: "session-stop", sessionId: "s", message: "x" } as never,
      env,
      async () => {
        throw new Error("Cannot find package 'baileys'");
      },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("Cannot find package");
  });

  it("requires a home chat for sending", async () => {
    const result = await sendWhatsApp({ event: "session-stop", sessionId: "s", message: "x" } as never, { OMC_WHATSAPP_AUTH_DIR: dir }, async () => {
      throw new Error("must not load");
    });
    expect(result.error).toContain("OMC_WHATSAPP_HOME_CHANNEL");
  });
});

describe("whatsapp reconnect (fake timers)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Lets the promise callbacks queued by the adapter run; the clock does not move. */
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const closeWith = (statusCode: number) => ({ connection: "close", lastDisconnect: { error: { output: { statusCode } } } });

  it("doubles the reconnect pause from one second and caps it at one minute", () => {
    expect([0, 1, 2, 3].map((failures) => whatsAppReconnectDelay(failures))).toEqual([1000, 2000, 4000, 8000]);
    expect(whatsAppReconnectDelay(10)).toBe(60_000);
  });

  it("closes a dropped socket and its listeners, then opens a new one after a pause that doubles", async () => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-reconnect"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    expect(fake.sockets).toHaveLength(1);

    fake.sockets[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 428 } } } });
    await settle();
    expect(fake.sockets[0].ended).toBe(1);
    expect(fake.sockets[0].listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(999);
    await settle();
    expect(fake.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    expect(logs.some((line) => line.includes("reconnecting in 1 s"))).toBe(true);

    fake.sockets[1].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 440 } } } });
    await settle();
    await vi.advanceTimersByTimeAsync(1999);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    expect(logs.some((line) => line.includes("reconnecting in 2 s"))).toBe(true);

    controller.abort();
    await run;
    expect(fake.sockets[2].ended).toBe(1);
  });

  it("does not reconnect after a logout and logs that the session must be paired again", async () => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-logout"), homeChannel: undefined },
      onMessage: noop,
      signal: new AbortController().signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
    await run;
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(fake.sockets).toHaveLength(1);
    expect(logs.some((line) => line.includes("logged out") && line.includes("restart the reply listener"))).toBe(true);
  });

  it("keeps growing the pause after a connection that closes before it stayed open for a minute", async () => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-short-open"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    fake.sockets[1].emit("connection.update", { connection: "open" });
    await vi.advanceTimersByTimeAsync(1000);
    fake.sockets[1].emit("connection.update", closeWith(428));
    await settle();
    await vi.advanceTimersByTimeAsync(1999);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    expect(logs.filter((line) => line.includes("reconnecting in")).map((line) => line.slice(line.indexOf("reconnecting in")))).toEqual([
      "reconnecting in 1 s",
      "reconnecting in 2 s",
    ]);
    controller.abort();
    await run;
  });

  it("starts the pause again at one second after a connection that stayed open for a minute", async () => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-stable"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    fake.sockets[1].emit("connection.update", { connection: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
    fake.sockets[1].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(999);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    expect(logs.filter((line) => line.includes("reconnecting in")).map((line) => line.slice(line.indexOf("reconnecting in")))).toEqual([
      "reconnecting in 1 s",
      "reconnecting in 1 s",
    ]);
    controller.abort();
    await run;
  });

  it("reconnects after a replacement that follows a connection which stayed open for a minute, as a send on the session causes it", async () => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-replaced-after-stable"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", { connection: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
    fake.sockets[0].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    fake.sockets[1].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(1999);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    expect(logs.some((line) => line.startsWith("ERROR:"))).toBe(false);
    controller.abort();
    await run;
  });

  it("keeps the listener running through three sends within a minute, with a longer pause each time, and logs one WARN about another client", async () => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-three-sends"), homeChannel: undefined },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", { connection: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
    // First send: the stable listener is replaced and reconnects after one second.
    fake.sockets[0].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    // Second send, 19 s later, replaces the reconnected listener; the pause is two seconds.
    await vi.advanceTimersByTimeAsync(19_000);
    fake.sockets[1].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    // Third send, 18 s later, replaces it again; the pause is four seconds.
    await vi.advanceTimersByTimeAsync(18_000);
    fake.sockets[2].emit("connection.update", closeWith(440));
    await settle();
    await vi.advanceTimersByTimeAsync(4000);
    await settle();
    expect(fake.sockets).toHaveLength(4);
    expect(fake.sockets[3].ended).toBe(0);
    // The fourth listener still delivers inbound text.
    fake.sockets[3].emit("messages.upsert", {
      type: "notify",
      messages: [{ key: { remoteJid: "15550001@s.whatsapp.net", fromMe: false, id: "after" }, message: { conversation: "still here" } }],
    });
    expect(received.map((message) => message.messageId)).toEqual(["after"]);
    expect(logs.filter((line) => line.includes("reconnecting in")).map((line) => line.slice(line.indexOf("reconnecting in")))).toEqual([
      "reconnecting in 1 s",
      "reconnecting in 2 s",
      "reconnecting in 4 s",
    ]);
    expect(logs.filter((line) => line.startsWith("WARN: WhatsApp replaced"))).toHaveLength(1);
    expect(logs.filter((line) => line.startsWith("ERROR:"))).toEqual([]);
    controller.abort();
    await run;
    expect(fake.sockets[3].ended).toBe(1);
  });

  it("keeps the listener running after ten replacements in a row, with each pause at most one minute", async () => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-replaced-ten"), homeChannel: undefined },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    for (let socket = 0; socket < 10; socket++) {
      fake.sockets[socket].emit("connection.update", closeWith(440));
      await settle();
      await vi.advanceTimersByTimeAsync(whatsAppReconnectDelay(socket));
      await settle();
    }
    expect(fake.sockets).toHaveLength(11);
    fake.sockets[10].emit("messages.upsert", {
      type: "notify",
      messages: [{ key: { remoteJid: "15550001@s.whatsapp.net", fromMe: false, id: "after-ten" }, message: { conversation: "still here" } }],
    });
    expect(received.map((message) => message.messageId)).toEqual(["after-ten"]);
    const pauses = logs
      .filter((line) => line.includes("reconnecting in"))
      .map((line) => Number(/reconnecting in (\d+) s/.exec(line)?.[1]));
    expect(pauses).toHaveLength(10);
    expect(Math.max(...pauses)).toBe(60);
    expect(logs.filter((line) => line.startsWith("ERROR:"))).toEqual([]);
    controller.abort();
    await run;
  });

  it("opens the next socket at once only for the first restart request of a series", async () => {
    const fake = fakeBaileys();
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-restart-series"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", closeWith(515));
    await settle();
    expect(fake.sockets).toHaveLength(2);
    fake.sockets[1].emit("connection.update", closeWith(515));
    await settle();
    expect(fake.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    fake.sockets[2].emit("connection.update", closeWith(515));
    await settle();
    expect(fake.sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1999);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(fake.sockets).toHaveLength(4);
    controller.abort();
    await run;
  });

  it("pauses before a restart request that follows a connection which opened but did not stay open for a minute", async () => {
    const fake = fakeBaileys();
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-restart-opened"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", closeWith(515));
    await settle();
    expect(fake.sockets).toHaveLength(2);
    fake.sockets[1].emit("connection.update", { connection: "open" });
    await vi.advanceTimersByTimeAsync(1000);
    fake.sockets[1].emit("connection.update", closeWith(515));
    await settle();
    expect(fake.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(999);
    await settle();
    expect(fake.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(fake.sockets).toHaveLength(3);
    controller.abort();
    await run;
  });

  it("opens the next socket at once after a restart request that follows a connection which stayed open for a minute", async () => {
    const fake = fakeBaileys();
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-restart-stable"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", closeWith(515));
    await settle();
    fake.sockets[1].emit("connection.update", { connection: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
    fake.sockets[1].emit("connection.update", closeWith(515));
    await settle();
    expect(fake.sockets).toHaveLength(3);
    controller.abort();
    await run;
  });

  it.each([403, 411])("does not reconnect after status %i and logs it", async (statusCode) => {
    const fake = fakeBaileys();
    const logs: string[] = [];
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, `wa-stop-${statusCode}`), homeChannel: undefined },
      onMessage: noop,
      signal: new AbortController().signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await settle();
    fake.sockets[0].emit("connection.update", closeWith(statusCode));
    await run;
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(fake.sockets).toHaveLength(1);
    expect(logs.some((line) => line.startsWith("ERROR:") && line.includes(`status ${statusCode}`))).toBe(true);
  });
});

interface FakeZca {
  module: ZcaModule;
  loginCalls: unknown[];
  qrCalls: number;
  messageHandler?: (message: unknown) => void;
  /** The fake listener: an EventEmitter, as zca-js's Listener is, so an unhandled 'error' throws. */
  listener: EventEmitter;
  /** Runs after the QR code is reported, while the adapter's file is in place. */
  afterQr?: () => void;
  sent: Array<{ text: string; threadId: string; type: number | undefined }>;
  started: number;
  stopped: number;
}

const QR_IMAGE = Buffer.from("fake-qr-png").toString("base64");

function fakeZca(
  qrCredentials = { imei: "imei-1", cookie: [], userAgent: "ua" },
  options: { expireFirst?: boolean; declineFirst?: boolean; hold?: boolean } = {},
): FakeZca {
  const emitter = new EventEmitter();
  const state: FakeZca = {
    module: undefined as unknown as ZcaModule,
    loginCalls: [],
    qrCalls: 0,
    listener: emitter,
    sent: [],
    started: 0,
    stopped: 0,
  };
  const api = {
    listener: {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        if (event === "message") state.messageHandler = handler;
        emitter.on(event, handler);
      },
      start: () => {
        state.started++;
      },
      stop: () => {
        state.stopped++;
      },
    },
    sendMessage: async (text: string, threadId: string, type?: number) => {
      state.sent.push({ text, threadId, type });
      return {};
    },
  };
  state.module = {
    Zalo: class {
      constructor(_options?: Record<string, unknown>) {}
      async loginQR(loginOptions?: Record<string, unknown>, callback?: (event: unknown) => unknown): Promise<unknown> {
        state.qrCalls++;
        callback?.({ type: 0, data: { image: QR_IMAGE }, actions: { saveToFile: async () => undefined, retry: () => undefined, abort: () => undefined } });
        state.afterQr?.();
        if (options.declineFirst || options.hold) {
          // Pending until the adapter acts: a declined scan is reported first, then the pairing waits for an abort.
          return new Promise<unknown>((_resolve, reject) => {
            const actions = { retry: () => undefined, abort: () => reject(new Error("pairing aborted")) };
            if (options.declineFirst) callback?.({ type: 3, data: { code: "code-1" }, actions });
          });
        }
        if (options.expireFirst && state.qrCalls === 1) {
          // The first code expires and waits for the adapter's retry; the retried login is the result of this one.
          await new Promise<void>((resolve) => {
            callback?.({ type: 1, data: null, actions: { retry: () => resolve(), abort: () => undefined } });
          });
          return this.loginQR(loginOptions, callback);
        }
        callback?.({ type: 4, data: qrCredentials });
        return api;
      }
      async login(credentials: unknown) {
        state.loginCalls.push(credentials);
        return api;
      }
    } as unknown as ZcaModule["Zalo"],
    ThreadType: { User: 0, Group: 1 },
  };
  return state;
}

describe("zalo personal inbound mapping", () => {
  it("maps a text message and drops own messages and non-text content", () => {
    expect(
      zaloPersonalInbound({
        isSelf: false,
        threadId: "t1",
        data: { msgId: "z1", content: " hey ", dName: "Ann", uidFrom: "u1" },
      }),
    ).toEqual({ platform: "zalo-personal", chat: "t1", senderId: "u1", sender: "Ann", messageId: "z1", text: "hey" });
    expect(zaloPersonalInbound({ isSelf: true, threadId: "t1", data: { msgId: "z2", content: "x", uidFrom: "u1" } })).toBeNull();
    expect(zaloPersonalInbound({ isSelf: false, threadId: "t1", data: { msgId: "z3", content: { href: "x" }, uidFrom: "u1" } })).toBeNull();
  });
});

describe("zalo personal session (fake zca-js)", () => {
  it("pairs once by QR when no credentials are stored and keeps the login credentials, owner-only", async () => {
    const authDir = join(dir, "zalo-pair");
    const fake = fakeZca();
    const env = { OMC_ZALO_PERSONAL_AUTH_DIR: authDir };
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings(env),
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await run;
    expect(fake.qrCalls).toBe(1);
    expect(logs.some((line) => line.includes("scan the QR code"))).toBe(true);
    const stored = JSON.parse(readFileSync(join(authDir, "credentials.json"), "utf-8")) as { imei: string };
    expect(stored.imei).toBe("imei-1");
    expect(statSync(join(authDir, "credentials.json")).mode & 0o777).toBe(0o600);
    expect(fake.started).toBe(1);
    expect(fake.stopped).toBe(1);
  });

  it("reuses the stored credentials on a later start without a new QR scan and hands every sender to the listener", async () => {
    const authDir = join(dir, "zalo-reuse");
    const first = fakeZca();
    const env = { OMC_ZALO_PERSONAL_AUTH_DIR: authDir };
    const firstController = new AbortController();
    const firstRun = runZaloPersonalInbound({
      settings: zaloPersonalSettings(env),
      onMessage: noop,
      signal: firstController.signal,
      log: noop,
      loadModule: async () => first.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    firstController.abort();
    await firstRun;

    const second = fakeZca();
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings(env),
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: noop,
      loadModule: async () => second.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second.qrCalls).toBe(0);
    expect(second.loginCalls).toEqual([{ imei: "imei-1", cookie: [], userAgent: "ua" }]);
    second.messageHandler?.({ isSelf: false, threadId: "t1", data: { msgId: "z9", content: "ok", uidFrom: "u1" } });
    second.messageHandler?.({ isSelf: false, threadId: "t1", data: { msgId: "z10", content: "no", uidFrom: "u2" } });
    expect(received.map((message) => [message.messageId, message.senderId])).toEqual([
      ["z9", "u1"],
      ["z10", "u2"],
    ]);
    controller.abort();
    await run;
  });

  it("sends to a home group with the group thread type, from stored credentials", async () => {
    const authDir = join(dir, "zalo-send");
    const seed = fakeZca();
    const env = { OMC_ZALO_PERSONAL_AUTH_DIR: authDir, OMC_ZALO_PERSONAL_HOME_CHANNEL: "g-9", OMC_ZALO_PERSONAL_HOME_TYPE: "group" };
    const controller = new AbortController();
    const pairing = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => seed.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await pairing;

    const sender = fakeZca();
    const result = await sendZaloPersonal({ event: "session-stop", sessionId: "s", message: "hi group" } as never, env, async () => sender.module);
    expect(result).toEqual({ platform: "zalo-personal", success: true });
    expect(sender.sent).toEqual([{ text: "hi group", threadId: "g-9", type: 1 }]);
  });

  it("refuses to send before a QR pairing has stored credentials", async () => {
    const env = { OMC_ZALO_PERSONAL_AUTH_DIR: join(dir, "never-paired"), OMC_ZALO_PERSONAL_HOME_CHANNEL: "t1" };
    const result = await sendZaloPersonal({ event: "session-stop", sessionId: "s", message: "x" } as never, env, async () => fakeZca().module);
    expect(result.success).toBe(false);
    expect(result.error).toContain("not paired");
  });
});

describe("zalo personal pairing and listener errors (fake zca-js)", () => {
  it("writes the pairing QR to an owner-only file in the auth directory, logs its path and removes it after pairing", async () => {
    const authDir = join(dir, "zalo-qr-file");
    const fake = fakeZca();
    const seen: { file?: string; fileMode?: number; dirMode?: number } = {};
    fake.afterQr = () => {
      seen.file = readFileSync(join(authDir, "pairing-qr.png"), "utf-8");
      seen.fileMode = statSync(join(authDir, "pairing-qr.png")).mode & 0o777;
      seen.dirMode = statSync(authDir).mode & 0o777;
    };
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await run;
    expect(seen.file).toBe("fake-qr-png");
    expect(seen.fileMode).toBe(0o600);
    expect(seen.dirMode).toBe(0o700);
    expect(logs.some((line) => line.includes(join(authDir, "pairing-qr.png")))).toBe(true);
    expect(logs.some((line) => line.includes(QR_IMAGE))).toBe(false);
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(false);
  });

  it("saves each QR image for the owner to scan, asks for a new one when it expires, and removes it after the login", async () => {
    const authDir = join(dir, "zalo-qr");
    const qrFile = join(authDir, "pairing-qr.png");
    const fake = fakeZca();
    const seen: string[] = [];
    const logs: string[] = [];
    const image = (text: string) => ({ image: Buffer.from(text).toString("base64") });
    fake.module.Zalo.prototype.loginQR = async function (_options?: unknown, callback?: (event: unknown) => unknown) {
      callback?.({ type: 0, data: image("png-1") });
      seen.push(readFileSync(qrFile, "utf-8"));
      await new Promise<void>((resolve) => callback?.({ type: 1, data: null, actions: { retry: () => resolve() } }));
      callback?.({ type: 0, data: image("png-2") });
      seen.push(readFileSync(qrFile, "utf-8"));
      callback?.({ type: 4, data: { imei: "imei-1", cookie: [], userAgent: "ua" } });
      return { listener: { on: noop, start: noop, stop: noop }, sendMessage: async () => ({}) };
    };
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await vi.waitFor(() => expect(existsSync(join(authDir, "credentials.json"))).toBe(true));
    expect(seen).toEqual(["png-1", "png-2"]);
    expect(logs.filter((line) => line.includes(qrFile))).toHaveLength(2);
    expect(existsSync(qrFile)).toBe(false);
    controller.abort();
    await run;
  });

  it("asks for a new code when the first one expires and pairs with the second", async () => {
    const authDir = join(dir, "zalo-expired");
    const fake = fakeZca(undefined, { expireFirst: true });
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    void run;
    expect(fake.qrCalls).toBe(2);
    expect(logs.some((line) => line.includes("expired"))).toBe(true);
    expect((JSON.parse(readFileSync(join(authDir, "credentials.json"), "utf-8")) as { imei: string }).imei).toBe("imei-1");
  });

  it("logs a listener error and keeps the session running", async () => {
    const authDir = join(dir, "zalo-listener-error");
    const fake = fakeZca();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    fake.listener.emit("error", new Error("socket reset"));
    expect(logs.some((line) => line.includes("socket reset"))).toBe(true);
    expect(fake.stopped).toBe(0);
    controller.abort();
    await run;
    expect(fake.stopped).toBe(1);
  });
});

describe("whatsapp chats, reconnect pause and pairing file", () => {
  const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  const closed = { connection: "close", lastDisconnect: { error: { output: { statusCode: 500 } } } };

  it("drops group, status, broadcast and newsletter messages before the sender gate", () => {
    for (const remoteJid of ["g1@g.us", "status@broadcast", "1234@broadcast", "1234@newsletter"]) {
      expect(whatsAppInbound({ key: { remoteJid, fromMe: false, id: "W9" }, message: { conversation: "x" } })).toBeNull();
    }
  });

  it("removes the pairing file in the abort itself, before the run settles", async () => {
    const authDir = join(dir, "wa-qr-abort");
    const fake = fakeBaileys();
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir, homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
      renderQr: drawQr,
    });
    await tick();
    fake.sockets[0].emit("connection.update", { qr: "2@pairing-ref" });
    await vi.waitFor(() => expect(existsSync(join(authDir, "pairing-qr.txt"))).toBe(true));
    controller.abort();
    expect(existsSync(join(authDir, "pairing-qr.txt"))).toBe(false);
    await run;
  });

  it("does not write a code whose drawing ends after the pairing was stopped", async () => {
    const authDir = join(dir, "wa-qr-late");
    const fake = fakeBaileys();
    const controller = new AbortController();
    let finishDrawing: (text: string) => void = noop;
    const run = runWhatsAppInbound({
      settings: { authDir, homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
      renderQr: () => new Promise((resolve) => (finishDrawing = resolve)),
    });
    await tick();
    fake.sockets[0].emit("connection.update", { qr: "2@pairing-ref" });
    controller.abort();
    finishDrawing("late");
    await run;
    await tick();
    expect(existsSync(join(authDir, "pairing-qr.txt"))).toBe(false);
  });

  it("keeps the newest pairing code when the drawing of an older code ends last", async () => {
    const authDir = join(dir, "wa-qr-order");
    const fake = fakeBaileys();
    const drawings = new Map<string, (text: string) => void>();
    const renderQr = (data: string) => new Promise<string>((resolve) => drawings.set(data, resolve));
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir, homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
      renderQr,
    });
    await tick();
    fake.sockets[0].emit("connection.update", { qr: "2@first" });
    fake.sockets[0].emit("connection.update", { qr: "2@second" });
    await vi.waitFor(() => expect(drawings.has("2@second")).toBe(true));
    drawings.get("2@second")?.("second-code");
    await vi.waitFor(() => expect(readFileSync(join(authDir, "pairing-qr.txt"), "utf-8")).toBe("second-code"));
    drawings.get("2@first")?.("first-code");
    await tick();
    expect(readFileSync(join(authDir, "pairing-qr.txt"), "utf-8")).toBe("second-code");
    controller.abort();
    await run;
  });

  it("opens the next socket at once after a scan, and pauses when the restart request repeats", async () => {
    const authDir = join(dir, "wa-restart");
    const fake = fakeBaileys();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir, homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
      renderQr: drawQr,
    });
    await tick();
    const restart = { connection: "close", lastDisconnect: { error: { output: { statusCode: 515 } } } };
    fake.sockets[0].emit("connection.update", { qr: "2@pairing-ref" });
    await vi.waitFor(() => expect(existsSync(join(authDir, "pairing-qr.txt"))).toBe(true));
    fake.sockets[0].emit("connection.update", restart);
    await vi.waitFor(() => expect(fake.sockets).toHaveLength(2));
    expect(existsSync(join(authDir, "pairing-qr.txt"))).toBe(false);
    expect(logs.some((line) => line.includes("reconnecting in"))).toBe(false);
    fake.sockets[1].emit("connection.update", restart);
    await vi.waitFor(() => expect(logs.some((line) => line.includes("reconnecting in 1 s"))).toBe(true));
    controller.abort();
    await run;
  });

  it("reports a failed credential write instead of leaving the rejection unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(noop);
    const saveCreds = async (): Promise<void> => {
      throw new Error("disk full");
    };
    try {
      const fake = fakeBaileys({ saveCreds });
      const logs: string[] = [];
      const controller = new AbortController();
      const run = runWhatsAppInbound({
        settings: { authDir: join(dir, "wa-creds"), homeChannel: undefined },
        onMessage: noop,
        signal: controller.signal,
        log: (message) => logs.push(message),
        loadModule: async () => fake.module,
      });
      await tick();
      fake.sockets[0].emit("creds.update", {});
      await vi.waitFor(() => expect(logs.some((line) => line.includes("disk full"))).toBe(true));
      controller.abort();
      await run;

      const sender = fakeBaileys({ saveCreds });
      const env = { OMC_WHATSAPP_AUTH_DIR: dir, OMC_WHATSAPP_HOME_CHANNEL: "15550001@s.whatsapp.net" };
      const sending = sendWhatsApp({ event: "session-stop", sessionId: "s", message: "done" } as never, env, async () => sender.module);
      await vi.waitFor(() => expect(sender.sockets[0]?.listeners.has("connection.update")).toBe(true));
      sender.sockets[0].emit("creds.update", {});
      sender.sockets[0].emit("connection.update", { connection: "open" });
      expect(await sending).toEqual({ platform: "whatsapp", success: true });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
      await tick();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      warn.mockRestore();
    }
  });

  it("reports a send as done only after its credential write has settled", async () => {
    let finishWrite: () => void = noop;
    const saveCreds = () => new Promise<void>((resolve) => (finishWrite = resolve));
    const sender = fakeBaileys({ saveCreds });
    const env = { OMC_WHATSAPP_AUTH_DIR: dir, OMC_WHATSAPP_HOME_CHANNEL: "15550001@s.whatsapp.net" };
    const sending = sendWhatsApp({ event: "session-stop", sessionId: "s", message: "done" } as never, env, async () => sender.module);
    await vi.waitFor(() => expect(sender.sockets[0]?.listeners.has("connection.update")).toBe(true));
    sender.sockets[0].emit("creds.update", {});
    sender.sockets[0].emit("connection.update", { connection: "open" });
    let settled = false;
    void sending.then(() => {
      settled = true;
    });
    await tick();
    expect(sender.sent).toEqual([{ jid: "15550001@s.whatsapp.net", content: { text: "done" } }]);
    expect(settled).toBe(false);
    finishWrite();
    expect(await sending).toEqual({ platform: "whatsapp", success: true });
  });

  it("does not wait out the reconnect pause when aborted during it", async () => {
    const fake = fakeBaileys();
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-pause"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await tick();
    fake.sockets[0].emit("connection.update", closed);
    await tick();
    const started = Date.now();
    controller.abort();
    await run;
    expect(Date.now() - started).toBeLessThan(500);
    expect(fake.sockets).toHaveLength(1);
  });

  it("runs the credential writes one after another and opens no socket after a restart before they settle", async () => {
    const writes: Array<() => void> = [];
    let saves = 0;
    const saveCreds = () =>
      new Promise<void>((resolve) => {
        saves++;
        writes.push(resolve);
      });
    const fake = fakeBaileys({ saveCreds });
    const controller = new AbortController();
    const run = runWhatsAppInbound({
      settings: { authDir: join(dir, "wa-creds-order"), homeChannel: undefined },
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
      renderQr: drawQr,
    });
    await tick();
    fake.sockets[0].emit("creds.update", {});
    fake.sockets[0].emit("creds.update", {});
    await tick();
    expect(saves).toBe(1);
    fake.sockets[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 515 } } } });
    await tick();
    expect(fake.sockets).toHaveLength(1);
    writes[0]();
    await tick();
    expect(saves).toBe(2);
    expect(fake.sockets).toHaveLength(1);
    writes[1]();
    await vi.waitFor(() => expect(fake.sockets).toHaveLength(2));
    controller.abort();
    await run;
  });
});

describe("zalo personal pairing stops", () => {
  it("logs a declined scan, stops the pairing and leaves no QR file", async () => {
    const authDir = join(dir, "zalo-declined");
    const fake = fakeZca(undefined, { declineFirst: true });
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: (message) => logs.push(message),
      loadModule: async () => fake.module,
    });
    await expect(run).rejects.toThrow("pairing aborted");
    expect(logs.some((line) => line.includes("declined"))).toBe(true);
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(false);
    expect(existsSync(join(authDir, "credentials.json"))).toBe(false);
  });

  it("removes the QR file in the abort itself while a pairing waits for the scan", async () => {
    const authDir = join(dir, "zalo-abort-qr");
    const fake = fakeZca(undefined, { hold: true });
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(true);
    controller.abort();
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(false);
    void run;
  });
});

interface ScriptedZca {
  module: ZcaModule;
  loginCalls: number;
  aborts: number;
  retries: number;
  /** Sends one login event to the adapter's callback of the pending pairing. */
  emit(type: number, data?: unknown): void;
}

/**
 * A zca-js stand-in whose login events the test sends one by one. As in zca-js, retry starts a new login whose result
 * is the result of the old promise, so the old actions are settled, and abort rejects the pending login.
 */
function scriptedZca(): ScriptedZca {
  const state: ScriptedZca = {
    module: undefined as unknown as ZcaModule,
    loginCalls: 0,
    aborts: 0,
    retries: 0,
    emit: () => {
      throw new Error("no pending login");
    },
  };
  const startLogin = (callback?: (event: unknown) => unknown): Promise<unknown> => {
    state.loginCalls++;
    return new Promise((resolve, reject) => {
      const actions = {
        retry: () => {
          state.retries++;
          resolve(startLogin(callback));
        },
        abort: () => {
          state.aborts++;
          reject(new Error("ZaloApiLoginQRAborted"));
        },
      };
      state.emit = (type, data) => callback?.({ type, data: data ?? null, actions });
    });
  };
  state.module = {
    Zalo: class {
      loginQR(_options?: Record<string, unknown>, callback?: (event: unknown) => unknown): Promise<unknown> {
        return startLogin(callback);
      }
    } as unknown as ZcaModule["Zalo"],
    ThreadType: { User: 0, Group: 1 },
  };
  return state;
}

describe("zalo personal pairing stops at any point (scripted zca-js)", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const finishesWithin = (promise: Promise<unknown>, ms: number) =>
    Promise.race([promise.then(() => true), wait(ms).then(() => false)]);

  it("stops a pairing that waits for the first code, and a code that arrives later writes no QR file", async () => {
    const authDir = join(dir, "zalo-abort-before-code");
    const fake = scriptedZca();
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await wait(20);
    expect(fake.loginCalls).toBe(1);
    controller.abort();
    expect(await finishesWithin(run, 500)).toBe(true);
    const aborts = fake.aborts;
    fake.emit(0, { image: QR_IMAGE });
    expect(fake.aborts).toBe(aborts + 1);
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(false);
    await expect(run).resolves.toBeUndefined();
  });

  it("stops a pairing that waits for a new code after an expiry, and a code that arrives later writes no QR file", async () => {
    const authDir = join(dir, "zalo-abort-between-codes");
    const fake = scriptedZca();
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await wait(20);
    fake.emit(0, { image: QR_IMAGE });
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(true);
    fake.emit(1);
    expect(fake.retries).toBe(1);
    controller.abort();
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(false);
    expect(await finishesWithin(run, 500)).toBe(true);
    const aborts = fake.aborts;
    fake.emit(0, { image: QR_IMAGE });
    expect(fake.aborts).toBe(aborts + 1);
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(false);
  });

  it("ends the run without error when the abort rejects the pending pairing", async () => {
    const authDir = join(dir, "zalo-abort-rejects");
    const fake = scriptedZca();
    const controller = new AbortController();
    const run = runZaloPersonalInbound({
      settings: zaloPersonalSettings({ OMC_ZALO_PERSONAL_AUTH_DIR: authDir }),
      onMessage: noop,
      signal: controller.signal,
      log: noop,
      loadModule: async () => fake.module,
    });
    await wait(20);
    fake.emit(0, { image: QR_IMAGE });
    controller.abort();
    expect(fake.aborts).toBe(1);
    await expect(run).resolves.toBeUndefined();
    expect(existsSync(join(authDir, "pairing-qr.png"))).toBe(false);
  });
});

describe("pairing QR file", () => {
  it("sets owner-only mode on an existing file that others could read", () => {
    const authDir = join(dir, "qr-existing-mode");
    mkdirSync(authDir, { recursive: true });
    const file = join(authDir, "pairing-qr.txt");
    writeFileSync(file, "old-code", { mode: 0o644 });
    chmodSync(file, 0o644);
    writePairingQr(file, "new-code");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf-8")).toBe("new-code");
  });
});

describe("registration of the unofficial-library platforms", () => {
  it("registers each adapter behind its own switch", () => {
    expect(platformAdapter("whatsapp")?.id).toBe("whatsapp");
    expect(platformAdapter("zalo-personal")?.id).toBe("zalo-personal");
    expect(isAdapterActivated("whatsapp", { OMC_WHATSAPP: "1" })).toBe(true);
    expect(isAdapterActivated("zalo-personal", { OMC_ZALO_PERSONAL: "1" })).toBe(true);
    expect(isAdapterActivated("whatsapp", {})).toBe(false);
  });
});
