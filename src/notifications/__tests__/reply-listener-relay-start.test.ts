/**
 * The reply listener's start of inbound adapters. pollLoop reads the daemon config (getReplyListenerConfig), then starts
 * each active adapter that takes input. The relay adapter starts only when its switch is on, a relay-only daemon starts
 * the relay alone, and without a daemon config the daemon stops before any adapter starts. The scheduled chat turns run
 * on the daemon's tick only when the daemon is not relay-only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerPlatform } from "../platforms/registry.js";

const config = vi.hoisted(() => ({ reply: null as unknown }));
const relayInbound = vi.hoisted(() => vi.fn(async (_onMessage: unknown, _signal: AbortSignal, _log: unknown) => {}));
const chatInbound = vi.hoisted(() => vi.fn(async (_onMessage: unknown, _signal: AbortSignal, _log: unknown) => {}));

vi.mock("../config.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getReplyListenerConfig: () => config.reply,
    getNotificationConfig: () => ({}),
    getReplyListenerPlatformConfig: () => ({}),
  };
});

// The poll interval is an hour, so the loop stays idle after the assertions and never polls a platform.
const replyConfig = { pollIntervalMs: 3_600_000, rateLimitPerMinute: 60 };
const savedHome = process.env.OMC_HOME;
let dir: string;
let logFile: string;
let reply: typeof import("../reply-listener.js");

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "reply-start-"));
  // The daemon's state paths are read when its module loads, so OMC_HOME is set first.
  process.env.OMC_HOME = dir;
  logFile = join(dir, "state", "reply-listener.log");
  reply = await import("../reply-listener.js");
  registerPlatform({ id: "relay", send: async () => ({ platform: "relay", success: true }), startInbound: relayInbound });
  // A second chat adapter with its own switch: a relay-only daemon must leave it out even when it is switched on.
  registerPlatform({ id: "fake-chat", send: async () => ({ platform: "fake-chat", success: true }), startInbound: chatInbound });
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
  delete process.env.OMC_RELAY;
  rmSync(dir, { recursive: true, force: true });
});

describe("reply listener starts the relay adapter", () => {
  beforeEach(() => {
    relayInbound.mockClear();
    chatInbound.mockClear();
    config.reply = replyConfig;
    rmSync(logFile, { force: true });
  });

  afterEach(() => {
    delete process.env.OMC_RELAY;
    delete process.env.OMC_FAKE_CHAT;
  });

  it("starts the relay inbound once the reply config is there and OMC_RELAY=1", async () => {
    process.env.OMC_RELAY = "1";
    void reply.pollLoop();
    await vi.waitFor(() => expect(relayInbound).toHaveBeenCalledTimes(1));
    const [onMessage, signal, log] = relayInbound.mock.calls[0];
    expect(typeof onMessage).toBe("function");
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(typeof log).toBe("function");
  });

  it("does not start the relay inbound while its switch is off", async () => {
    void reply.pollLoop();
    // The adapters are started before the daemon logs its prune; the log shows that the loop got past them.
    await vi.waitFor(() => expect(readFileSync(logFile, "utf-8")).toMatch(/Pruned stale registry entries|Failed to prune/));
    expect(relayInbound).not.toHaveBeenCalled();
  });

  it("starts every switched-on chat adapter when the daemon is not relay-only", async () => {
    process.env.OMC_RELAY = "1";
    process.env.OMC_FAKE_CHAT = "1";
    void reply.pollLoop();
    await vi.waitFor(() => {
      expect(relayInbound).toHaveBeenCalledTimes(1);
      expect(chatInbound).toHaveBeenCalledTimes(1);
    });
  });

  it("starts only the relay inbound when the daemon is relay-only", async () => {
    config.reply = { ...replyConfig, relayOnly: true, routes: [] };
    process.env.OMC_RELAY = "1";
    process.env.OMC_FAKE_CHAT = "1";
    void reply.pollLoop();
    await vi.waitFor(() => expect(relayInbound).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(readFileSync(logFile, "utf-8")).toMatch(/Pruned stale registry entries|Failed to prune/));
    expect(chatInbound).not.toHaveBeenCalled();
  });

  it("stops before any adapter starts when there is no daemon config", async () => {
    config.reply = null;
    process.env.OMC_RELAY = "1";
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    try {
      await expect(reply.pollLoop()).rejects.toThrow("process.exit");
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
    }
    expect(relayInbound).not.toHaveBeenCalled();
    expect(chatInbound).not.toHaveBeenCalled();
  });
});

describe("createMinimalDaemonEnv gives a relay-only daemon no provider keys", () => {
  const savedPersona = process.env.OMC_CHANNEL_GROUP_PERSONA;
  const savedKey = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    process.env.OMC_CHANNEL_GROUP_PERSONA = "1";
    process.env.ANTHROPIC_API_KEY = "test-key";
  });

  afterEach(() => {
    if (savedPersona === undefined) delete process.env.OMC_CHANNEL_GROUP_PERSONA;
    else process.env.OMC_CHANNEL_GROUP_PERSONA = savedPersona;
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
  });

  it("passes the provider keys to a daemon that runs the persona, and leaves them out of a relay-only one", () => {
    expect(reply.createMinimalDaemonEnv(false, false).ANTHROPIC_API_KEY).toBe("test-key");
    expect(reply.createMinimalDaemonEnv(false, true).ANTHROPIC_API_KEY).toBeUndefined();
  });
});

// A due job of a switched-on chat adapter is sent on the scheduled tick (60 s) while the group persona is on. The tick is
// a fake interval, advanced by the test; the poll loop and the job run use real timers.
describe.skipIf(process.platform === "win32")("reply listener runs the scheduled chat turns", () => {
  const sent: string[] = [];
  const savedPath = process.env.PATH;
  let channelCron: typeof import("../channel-cron.js");
  let chatState: typeof import("../chat-state.js");
  let cronRoom: string;

  beforeAll(async () => {
    // Loaded after beforeAll set OMC_HOME: the state paths of these modules are read at load.
    channelCron = await import("../channel-cron.js");
    chatState = await import("../chat-state.js");
    mkdirSync(join(dir, "cron-bin"), { recursive: true });
    writeFileSync(join(dir, "cron-bin", "claude"), `#!/bin/sh\necho "scheduled answer"\n`, { mode: 0o755 });
    registerPlatform({
      id: "scheduled-chat",
      canColdSend: true,
      send: async () => ({ platform: "scheduled-chat", success: true }),
      sendToChat: async (_chat, text) => {
        sent.push(text);
        return { platform: "scheduled-chat", success: true };
      },
    });
  });

  beforeEach(() => {
    sent.length = 0;
    process.env.PATH = `${join(dir, "cron-bin")}:${savedPath}`;
    process.env.OMC_SCHEDULED_CHAT = "1";
    process.env.OMC_CHANNEL_GROUP_PERSONA = "1";
    config.reply = replyConfig;
    rmSync(logFile, { force: true });
    cronRoom = join(dir, "state", "channels", "scheduled-chat", chatState.chatDirName("room-1"));
    rmSync(join(dir, "state", "channels", "scheduled-chat"), { recursive: true, force: true });
    mkdirSync(cronRoom, { recursive: true });
    // Due at once: the yearly job of January 1st, last due in 2021.
    channelCron.addChatJob(cronRoom, "room-1", "0 0 1 1 *", "yearly summary", new Date(2020, 0, 2));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.PATH = savedPath;
    delete process.env.OMC_SCHEDULED_CHAT;
    delete process.env.OMC_CHANNEL_GROUP_PERSONA;
  });

  // The poll loop logs its prune after the adapters and the scheduled turns are started.
  const startDaemon = async (): Promise<void> => {
    void reply.pollLoop();
    await vi.waitFor(() => expect(readFileSync(logFile, "utf-8")).toMatch(/Pruned stale registry entries|Failed to prune/));
  };

  it("sends the due job on the tick when the daemon is not relay-only", async () => {
    await startDaemon();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(() => expect(sent).toEqual(["scheduled answer"]), { timeout: 5_000 });
  });

  it("sends nothing on the tick when the daemon is relay-only", async () => {
    config.reply = { ...replyConfig, relayOnly: true, routes: [] };
    await startDaemon();
    // No tick is registered: the only fake interval of this test's daemon is the scheduled turns' tick.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    // A run started by the tick would send within this window; the test above sends on the same tick.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sent).toEqual([]);
  });
});
