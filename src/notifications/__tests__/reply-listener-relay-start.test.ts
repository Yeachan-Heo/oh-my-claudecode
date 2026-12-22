/**
 * The reply listener's start of inbound adapters. pollLoop reads the reply config (getReplyConfig), then starts each
 * active adapter that takes input. The relay adapter starts only when its switch is on, and without a reply config the
 * daemon stops before any adapter starts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerPlatform } from "../platforms/registry.js";

const config = vi.hoisted(() => ({ reply: null as unknown }));
const relayInbound = vi.hoisted(() => vi.fn(async (_onMessage: unknown, _signal: AbortSignal, _log: unknown) => {}));

vi.mock("../config.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getReplyConfig: () => config.reply,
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
    config.reply = replyConfig;
    rmSync(logFile, { force: true });
  });

  afterEach(() => {
    delete process.env.OMC_RELAY;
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

  it("stops before any adapter starts when there is no reply config", async () => {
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
  });
});
