import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import {
  runWhatsAppInbound,
  sendWhatsApp,
  whatsAppInbound,
  type BaileysModule,
  type BaileysSocket,
} from "../../platforms/whatsapp.js";
import {
  runZaloPersonalInbound,
  sendZaloPersonal,
  zaloPersonalInbound,
  zaloPersonalSettings,
  type LoginEvent,
  type ZcaModule,
} from "../../platforms/zalo-personal.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "unofficial-libs-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const noop = (): void => undefined;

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
        key: { remoteJid: "g1@g.us", fromMe: false, id: "W2", participant: "15550002:7@s.whatsapp.net" },
        message: { extendedTextMessage: { text: "group text" } },
      })?.senderId,
    ).toBe("15550002@s.whatsapp.net");
  });

  it("drops own messages, non-text content and empty text", () => {
    expect(whatsAppInbound({ key: { remoteJid: "a@s.whatsapp.net", fromMe: true, id: "W3" }, message: { conversation: "mine" } })).toBeNull();
    expect(whatsAppInbound({ key: { remoteJid: "a@s.whatsapp.net", fromMe: false, id: "W4" }, message: { imageMessage: {} } } as never)).toBeNull();
    expect(whatsAppInbound({ key: { remoteJid: "a@s.whatsapp.net", fromMe: false, id: "W5" }, message: { conversation: "  " } })).toBeNull();
  });
});

interface FakeBaileys {
  module: BaileysModule;
  listeners: Map<string, (payload: unknown) => void>;
  sent: Array<{ jid: string; content: { text: string } }>;
  ended: number;
}

function fakeBaileys(): FakeBaileys {
  const listeners = new Map<string, (payload: unknown) => void>();
  const sent: FakeBaileys["sent"] = [];
  let ended = 0;
  const socket: BaileysSocket = {
    ev: {
      on: (event, listener) => {
        listeners.set(event, listener);
        // A connection opens after the listener is attached, as Baileys reports it.
        if (event === "connection.update") queueMicrotask(() => listener({ connection: "open" }));
      },
    },
    sendMessage: async (jid, content) => {
      sent.push({ jid, content });
      return {};
    },
    end: () => {
      ended++;
    },
  };
  const module: BaileysModule = {
    makeWASocket: () => socket,
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => undefined }),
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  };
  return {
    module,
    listeners,
    sent,
    get ended() {
      return ended;
    },
  };
}

describe("whatsapp over Baileys (fake module)", () => {
  it("delivers messages from allowed senders on a notify upsert and ignores other upsert types", async () => {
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
      senderAllowed: (senderId) => senderId === "15550001@s.whatsapp.net",
      loadModule: async () => fake.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const upsert = fake.listeners.get("messages.upsert");
    upsert?.({
      type: "append",
      messages: [{ key: { remoteJid: "15550001@s.whatsapp.net", fromMe: false, id: "old" }, message: { conversation: "old" } }],
    });
    upsert?.({
      type: "notify",
      messages: [
        { key: { remoteJid: "15550001@s.whatsapp.net", fromMe: false, id: "n1" }, message: { conversation: "hi" } },
        { key: { remoteJid: "15559999@s.whatsapp.net", fromMe: false, id: "n2" }, message: { conversation: "spam" } },
      ],
    });
    expect(received.map((message) => message.messageId)).toEqual(["n1"]);
    controller.abort();
    await run;
    expect(fake.ended).toBeGreaterThan(0);
  });

  it("sends one text to the home chat and closes the socket", async () => {
    const fake = fakeBaileys();
    const env = { OMC_WHATSAPP_AUTH_DIR: dir, OMC_WHATSAPP_HOME_CHANNEL: "15550001@s.whatsapp.net" };
    const result = await sendWhatsApp({ event: "session-stop", sessionId: "s", message: "done" } as never, env, async () => fake.module);
    expect(result).toEqual({ platform: "whatsapp", success: true });
    expect(fake.sent).toEqual([{ jid: "15550001@s.whatsapp.net", content: { text: "done" } }]);
    expect(fake.ended).toBe(1);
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

describe("whatsapp connection lifecycle (fake module)", () => {
  /** A module whose every socket is kept, with one listener map each, so a test can drive the connections one by one. */
  function sessions(saveCreds: () => Promise<void> = async () => undefined) {
    const sockets: Array<Map<string, (payload: unknown) => void>> = [];
    const module: BaileysModule = {
      makeWASocket: () => {
        const listeners = new Map<string, (payload: unknown) => void>();
        sockets.push(listeners);
        return { ev: { on: (event, listener) => void listeners.set(event, listener) }, sendMessage: async () => ({}), end: noop };
      },
      useMultiFileAuthState: async () => ({ state: {}, saveCreds }),
      DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    };
    const close = (index: number, statusCode: number) =>
      sockets[index].get("connection.update")?.({ connection: "close", lastDisconnect: { error: { output: { statusCode } } } });
    return { module, sockets, close };
  }

  function start(module: BaileysModule, reconnectDelayMs = 1) {
    const controller = new AbortController();
    const logs: string[] = [];
    const received: InboundMessage[] = [];
    const authDir = mkdtempSync(join(dir, "wa-"));
    const run = runWhatsAppInbound({
      settings: { authDir, homeChannel: undefined },
      onMessage: (message) => void received.push(message),
      signal: controller.signal,
      log: (line) => logs.push(line),
      senderAllowed: () => true,
      loadModule: async () => module,
      renderQr: async (data) => `drawn:${data}`,
      reconnectDelayMs,
    });
    return { run, controller, logs, received, qrFile: join(authDir, "pairing-qr.txt") };
  }

  it("writes the pairing QR for the owner only, logs its path, and removes it once paired", async () => {
    const wa = sessions();
    const { run, controller, logs, qrFile } = start(wa.module, 60_000);
    await vi.waitFor(() => expect(wa.sockets).toHaveLength(1));
    wa.sockets[0].get("connection.update")?.({ qr: "secret-ref" });
    await vi.waitFor(() => expect(logs.some((line) => line.includes(qrFile))).toBe(true));
    expect(readFileSync(qrFile, "utf-8")).toBe("drawn:secret-ref");
    if (process.platform !== "win32") expect(statSync(qrFile).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).not.toContain("secret-ref");

    // Baileys closes the socket after a scan and expects a new one at once, not after the reconnect delay.
    wa.close(0, 515);
    await vi.waitFor(() => expect(wa.sockets).toHaveLength(2));
    expect(existsSync(qrFile)).toBe(false);
    controller.abort();
    await run;
  });

  it("opens a new socket after a lost connection and keeps receiving", async () => {
    const wa = sessions();
    const { run, controller, received } = start(wa.module);
    await vi.waitFor(() => expect(wa.sockets).toHaveLength(1));
    wa.close(0, 428);
    await vi.waitFor(() => expect(wa.sockets).toHaveLength(2));
    wa.sockets[1].get("messages.upsert")?.({
      type: "notify",
      messages: [{ key: { remoteJid: "a@s.whatsapp.net", fromMe: false, id: "after" }, message: { conversation: "hi" } }],
    });
    expect(received.map((message) => message.messageId)).toEqual(["after"]);
    controller.abort();
    await run;
  });

  it("stops without a new socket after a logout, and at once on shutdown during a reconnect delay", async () => {
    const out = sessions();
    const first = start(out.module);
    await vi.waitFor(() => expect(out.sockets).toHaveLength(1));
    out.close(0, 401);
    await first.run;
    expect(out.sockets).toHaveLength(1);
    expect(first.logs.some((line) => line.includes("logged out"))).toBe(true);

    const lost = sessions();
    const second = start(lost.module, 60_000);
    await vi.waitFor(() => expect(lost.sockets).toHaveLength(1));
    lost.close(0, 428);
    await vi.waitFor(() => expect(second.logs.some((line) => line.includes("reconnecting"))).toBe(true));
    second.controller.abort();
    await second.run;
    expect(lost.sockets).toHaveLength(1);
  });

  it("reports a failed credential write instead of leaving the rejection unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(noop);
    try {
      const wa = sessions(async () => {
        throw new Error("disk full");
      });
      const { run, controller, logs } = start(wa.module);
      await vi.waitFor(() => expect(wa.sockets).toHaveLength(1));
      wa.sockets[0].get("creds.update")?.({});
      await vi.waitFor(() => expect(logs.some((line) => line.includes("disk full"))).toBe(true));
      controller.abort();
      await run;

      const env = { OMC_WHATSAPP_AUTH_DIR: dir, OMC_WHATSAPP_HOME_CHANNEL: "a@s.whatsapp.net" };
      const sending = sendWhatsApp({ event: "session-stop", sessionId: "s", message: "done" } as never, env, async () => wa.module);
      await vi.waitFor(() => expect(wa.sockets).toHaveLength(2));
      wa.sockets[1].get("creds.update")?.({});
      wa.sockets[1].get("connection.update")?.({ connection: "open" });
      expect(await sending).toEqual({ platform: "whatsapp", success: true });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      warn.mockRestore();
    }
  });
});

interface FakeZca {
  module: ZcaModule;
  loginCalls: unknown[];
  qrCalls: number;
  messageHandler?: (message: unknown) => void;
  sent: Array<{ text: string; threadId: string; type: number | undefined }>;
  started: number;
  stopped: number;
}

function fakeZca(qrCredentials = { imei: "imei-1", cookie: [], userAgent: "ua" }): FakeZca {
  const state: FakeZca = {
    module: undefined as unknown as ZcaModule,
    loginCalls: [],
    qrCalls: 0,
    sent: [],
    started: 0,
    stopped: 0,
  };
  const api = {
    listener: {
      on: (_event: "message", handler: (message: unknown) => void) => {
        state.messageHandler = handler;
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
      async loginQR(_options?: Record<string, unknown>, callback?: (event: unknown) => unknown) {
        state.qrCalls++;
        callback?.({ type: 0, data: { code: "qr", image: Buffer.from("png-1").toString("base64") } });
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
      senderAllowed: () => true,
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

  it("saves each QR image for the owner to scan, asks for a new one when it expires, and removes it after the login", async () => {
    const authDir = join(dir, "zalo-qr");
    const qrFile = join(authDir, "pairing-qr.png");
    const fake = fakeZca();
    const seen: string[] = [];
    const logs: string[] = [];
    const image = (text: string) => ({ image: Buffer.from(text).toString("base64") });
    fake.module.Zalo.prototype.loginQR = async function (_options?: unknown, callback?: (event: LoginEvent) => unknown) {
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
      senderAllowed: () => true,
      loadModule: async () => fake.module,
    });
    await vi.waitFor(() => expect(existsSync(join(authDir, "credentials.json"))).toBe(true));
    expect(seen).toEqual(["png-1", "png-2"]);
    expect(logs.filter((line) => line.includes(qrFile))).toHaveLength(2);
    expect(existsSync(qrFile)).toBe(false);
    controller.abort();
    await run;
  });

  it("reuses the stored credentials on a later start without a new QR scan", async () => {
    const authDir = join(dir, "zalo-reuse");
    const first = fakeZca();
    const env = { OMC_ZALO_PERSONAL_AUTH_DIR: authDir };
    const firstController = new AbortController();
    const firstRun = runZaloPersonalInbound({
      settings: zaloPersonalSettings(env),
      onMessage: noop,
      signal: firstController.signal,
      log: noop,
      senderAllowed: () => true,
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
      senderAllowed: (senderId) => senderId === "u1",
      loadModule: async () => second.module,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second.qrCalls).toBe(0);
    expect(second.loginCalls).toEqual([{ imei: "imei-1", cookie: [], userAgent: "ua" }]);
    second.messageHandler?.({ isSelf: false, threadId: "t1", data: { msgId: "z9", content: "ok", uidFrom: "u1" } });
    second.messageHandler?.({ isSelf: false, threadId: "t1", data: { msgId: "z10", content: "no", uidFrom: "u2" } });
    expect(received.map((message) => message.messageId)).toEqual(["z9"]);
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
      senderAllowed: () => true,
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

describe("registration of the unofficial-library platforms", () => {
  it("registers each adapter behind its own switch", () => {
    expect(platformAdapter("whatsapp")?.id).toBe("whatsapp");
    expect(platformAdapter("zalo-personal")?.id).toBe("zalo-personal");
    expect(isAdapterActivated("whatsapp", { OMC_WHATSAPP: "1" })).toBe(true);
    expect(isAdapterActivated("zalo-personal", { OMC_ZALO_PERSONAL: "1" })).toBe(true);
    expect(isAdapterActivated("whatsapp", {})).toBe(false);
  });
});
