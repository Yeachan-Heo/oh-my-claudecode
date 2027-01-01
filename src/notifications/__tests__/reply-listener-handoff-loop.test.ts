/**
 * The reply listener's poll loop with the code handed over (OMC_DAEMON_HANDOFF=1). pollLoop runs against fakes of the
 * daemon-code module, of spawn, and of the platform inputs. The fake clock moves one poll interval at a time, so the
 * 10 s wait of a handoff runs without real waiting.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { setTimeout as realSleep } from "node:timers/promises";
import type { DiscordVoiceSession } from "../../meetings/discord-voice.js";
import { RUNNING_VERSION, SERVICE_BUSY_EXIT } from "../../lib/daemon-code.js";
import { getPackageDir } from "../../utils/package-dir.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";
import { busyChatCount, queueChatTurn } from "../chat-state.js";
import { parseReplyRoutes, type InboundMessage } from "../inbound-router.js";
import { registerPlatform } from "../platforms/registry.js";
import {
  pollLoop,
  routeInbound,
  runReplyListenerForeground,
  type ReplyListenerDaemonConfig,
} from "../reply-listener.js";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "omc-reply-handoff-loop-"));
  process.env.OMC_HOME = dir;
  return dir;
});

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  nextDaemonCode: vi.fn(),
  serviceUpdate: vi.fn(),
  loadsInChild: vi.fn(),
  rejectDaemonCode: vi.fn(),
  startDiscordVoice: vi.fn(),
  relayInbound: vi.fn(async (_onMessage: unknown, _signal: AbortSignal, _log: unknown) => {}),
}));

const cfg = vi.hoisted(() => ({ reply: null as unknown }));
// The channel stream stands in only when a test enables it; its pass is busy while the test says so.
const channelFake = vi.hoisted(() => ({ enabled: false, busy: false }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

vi.mock("../config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config.js")>();
  return { ...actual, getReplyListenerConfig: () => cfg.reply };
});

vi.mock("../../lib/daemon-code.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/daemon-code.js")>();
  return {
    ...actual,
    nextDaemonCode: mocks.nextDaemonCode,
    serviceUpdate: mocks.serviceUpdate,
    loadsInChild: mocks.loadsInChild,
    rejectDaemonCode: mocks.rejectDaemonCode,
  };
});

vi.mock("../../meetings/discord-voice.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../meetings/discord-voice.js")>();
  return { ...actual, startDiscordVoice: mocks.startDiscordVoice };
});

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const sendToPane = vi.fn((_paneId: string, _text: string, _pressEnter?: boolean) => true);
  return {
    ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
    providerRunningInPaneAsync: vi.fn(async () => true),
    capturePaneContent: vi.fn(() => "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n"),
    sendToPane,
    sendToPaneOutcome: vi.fn((paneId: string, text: string, pressEnter?: boolean) =>
      sendToPane(paneId, text, pressEnter) ? "delivered" : "not_attempted",
    ),
  };
});

vi.mock("../channel-stream.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../channel-stream.js")>();
  const fake = {
    tick: async () => {},
    get busy() {
      return channelFake.busy;
    },
  };
  return {
    ...actual,
    createDaemonChannelStream: (...args: Parameters<typeof actual.createDaemonChannelStream>) =>
      channelFake.enabled ? (fake as never) : actual.createDaemonChannelStream(...args),
  };
});

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: vi.fn(() => ""),
}));

// The poll loop's clock and interval: a poll takes one interval of the fake clock.
const POLL_MS = 1_000;
const NEW_VERSION = "999.0.0";
const NEW_ROOT = join(stateHome, "new-root");
const NEW_CODE = { version: NEW_VERSION, root: NEW_ROOT, source: "test" };
const STATE_DIR = join(stateHome, "state");
const STATE_FILE = join(STATE_DIR, "reply-listener-state.json");
const PID_FILE = join(STATE_DIR, "reply-listener.pid");
const LOG_FILE = join(STATE_DIR, "reply-listener.log");
const ROUTES = parseReplyRoutes([
  { platform: "telegram", chat: "123", target: { pane: "%7" }, allowFrom: ["42"], activation: "always" },
]);

const ENV_KEYS = [
  "OMC_DAEMON_HANDOFF",
  "OMC_SERVICE",
  "OMC_RELAY",
  "OMC_REPLY_ROUTES",
  "OMC_MEETINGS",
  "OMC_DISCORD_VOICE",
  "OMC_REPLY_DEBOUNCE_MS",
  "ANTHROPIC_API_KEY",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<
  (typeof ENV_KEYS)[number],
  string | undefined
>;

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

type FakeChild = EventEmitter & {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  unref: () => void;
};

/** The children spawn has returned in this test: the successor of a handoff, or none. */
let children: FakeChild[] = [];

/** A child as spawn returns it. watchSuccessor reads exitCode and signalCode, which a running child reports as null. */
function spawnChild(): FakeChild {
  const child: FakeChild = Object.assign(new EventEmitter(), {
    pid: 5555,
    exitCode: null,
    signalCode: null,
    unref: () => {},
  });
  children.push(child);
  return child;
}

/** Versions the mocked update check rejected; a rejected version is not offered again. */
const rejected = new Set<string>();
/** Whether the update check offers the newer code. Closed while a test sets up the state the first check must see. */
const codeGate = { open: true };

function offeredCode(): typeof NEW_CODE | null {
  return codeGate.open && !rejected.has(NEW_VERSION) ? NEW_CODE : null;
}

function replyConfig(extra: Partial<ReplyListenerDaemonConfig> = {}): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    pollIntervalMs: POLL_MS,
    maxMessageLength: 500,
    rateLimitPerMinute: 60,
    includePrefix: true,
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: [],
    ...extra,
  };
}

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
const readState = (): Record<string, unknown> | null => (existsSync(STATE_FILE) ? readJson(STATE_FILE) : null);
const readLog = (): string => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf-8") : "");

/** Moves the fake clock by one poll interval and gives the loop's real work a turn. */
async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(POLL_MS);
  await realSleep(1);
}

/** Runs the loop one poll interval at a time until `done` holds. */
async function runUntil(done: () => boolean): Promise<void> {
  for (let round = 0; round < 60 && !done(); round++) await tick();
  expect(done()).toBe(true);
}

async function rounds(count: number): Promise<void> {
  for (let round = 0; round < count; round++) await tick();
}

// A chat turn that stays busy until releaseTurn is called.
let releaseTurn: () => void = () => {};
let turnDone: Promise<unknown> = Promise.resolve();

function holdChatTurn(): void {
  const gate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  turnDone = queueChatTurn(join(stateHome, "chat"), () => gate);
}

let exitSpy: { mockRestore: () => void } | undefined;
let signalListenersBefore: Map<"SIGTERM" | "SIGINT", Set<unknown>>;

beforeAll(() => {
  mkdirSync(STATE_DIR, { recursive: true });
  // Read when the first route is queued: a message is delivered in the turn after it arrives.
  process.env.OMC_REPLY_DEBOUNCE_MS = "0";
  registerPlatform({
    id: "relay",
    send: async () => ({ platform: "relay", success: true }),
    startInbound: mocks.relayInbound,
  });
});

afterAll(() => {
  restoreEnv();
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
});

beforeEach(() => {
  for (const file of [STATE_FILE, PID_FILE, LOG_FILE]) rmSync(file, { force: true });
  children = [];
  rejected.clear();
  codeGate.open = true;
  channelFake.enabled = false;
  channelFake.busy = false;
  cfg.reply = replyConfig();

  mocks.spawn.mockReset();
  mocks.spawn.mockImplementation(spawnChild);
  mocks.nextDaemonCode.mockReset();
  mocks.nextDaemonCode.mockImplementation(() => offeredCode());
  mocks.serviceUpdate.mockReset();
  mocks.serviceUpdate.mockImplementation(async () => offeredCode());
  mocks.loadsInChild.mockReset();
  mocks.loadsInChild.mockResolvedValue(true);
  mocks.rejectDaemonCode.mockReset();
  mocks.rejectDaemonCode.mockImplementation((version: string) => {
    rejected.add(version);
  });
  mocks.startDiscordVoice.mockReset();
  mocks.startDiscordVoice.mockResolvedValue(null);
  mocks.relayInbound.mockClear();
  vi.mocked(sendToPane).mockClear();

  process.env.OMC_DAEMON_HANDOFF = "1";
  process.env.OMC_RELAY = "1";
  exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  // Only the timers are faked: setImmediate and the real I/O of the loop keep running.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });

  // Each poll loop adds signal handlers; the ones of a test are removed after it.
  signalListenersBefore = new Map<"SIGTERM" | "SIGINT", Set<unknown>>(
    (["SIGTERM", "SIGINT"] as const).map((signal) => [signal, new Set<unknown>(process.listeners(signal))] as const),
  );
});

afterEach(async () => {
  // A loop left waiting on the fake clock never wakes again once the clock is uninstalled.
  vi.useRealTimers();
  exitSpy?.mockRestore();
  exitSpy = undefined;
  releaseTurn();
  await turnDone;
  await realSleep(1);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signalListenersBefore.get(signal)?.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
  restoreEnv();
});

describe("the poll loop's handoff to newer code", () => {
  it("delivers a routed message once, before the listener moves to the newer code", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    const config = replyConfig({ routes: ROUTES });
    cfg.reply = config;
    const message = {
      platform: "telegram",
      chat: "123",
      senderId: "42",
      sender: "user42",
      messageId: "m1",
      text: "run tests",
    } as unknown as InboundMessage;
    // The message waits in the batcher when the newer code is first offered, so that turn is busy and does not hand over.
    expect(routeInbound(message, config, null)).toBe(true);

    const run = pollLoop();
    await runUntil(() => mocks.spawn.mock.calls.length > 0);

    const paneCalls = vi.mocked(sendToPane).mock.calls.filter(([pane]) => pane === "%7");
    expect(paneCalls).toHaveLength(1);
    expect(paneCalls[0]).toEqual(["%7", "[reply:telegram] run tests", true]);
    expect(vi.mocked(sendToPane).mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.spawn.mock.invocationCallOrder[0]!,
    );
    expect(mocks.loadsInChild).toHaveBeenCalledWith(join(NEW_ROOT, "dist", "notifications", "reply-listener.js"));

    children[0]!.emit("exit", 0, null);
    await run;
  });

  it("hands the successor the provider keys the listener started with", async () => {
    process.env.ANTHROPIC_API_KEY = "key-at-start";

    const run = pollLoop();
    await runUntil(() => mocks.spawn.mock.calls.length > 0);

    expect(mocks.spawn.mock.calls[0]![2]).toMatchObject({ env: { ANTHROPIC_API_KEY: "key-at-start" } });
    children[0]!.emit("exit", 0, null);
    await run;
  });

  it("waits while a chat turn runs, without loading the newer code", async () => {
    holdChatTurn();
    const run = pollLoop();
    await runUntil(() => mocks.nextDaemonCode.mock.calls.length >= 3);

    expect(mocks.loadsInChild).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();

    releaseTurn();
    await turnDone;
    await realSleep(1);
    await runUntil(() => mocks.spawn.mock.calls.length > 0);

    expect(mocks.loadsInChild).toHaveBeenCalledTimes(1);
    children[0]!.emit("exit", 0, null);
    await run;
  });

  it("waits while a channel stream pass runs, and hands over once it ends", async () => {
    channelFake.enabled = true;
    channelFake.busy = true;

    const run = pollLoop();
    await runUntil(() => mocks.loadsInChild.mock.calls.length > 0);
    await rounds(2);

    expect(mocks.spawn).not.toHaveBeenCalled();

    channelFake.busy = false;
    await runUntil(() => mocks.spawn.mock.calls.length > 0);

    children[0]!.emit("exit", 0, null);
    await run;
  });

  it("resumes its inputs without a successor when a chat turn started at the stop outlasts the 10 s wait", async () => {
    // The turn starts when the inputs are stopped for the handoff, so the handoff finds it running for the whole wait.
    mocks.relayInbound.mockImplementationOnce(async (_onMessage, signal) => {
      signal.addEventListener("abort", () => holdChatTurn(), { once: true });
    });

    void pollLoop();
    await runUntil(() => mocks.relayInbound.mock.calls.length === 2);

    // The first inputs were stopped, and the second ones started after the wait.
    expect(mocks.relayInbound.mock.calls[0]![1].aborted).toBe(true);
    expect(busyChatCount()).toBe(1);
    expect(mocks.loadsInChild).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).not.toHaveBeenCalled();

    await rounds(3);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  describe("the Discord voice channel while a handoff waits", () => {
    beforeEach(() => {
      process.env.OMC_MEETINGS = "1";
      process.env.OMC_DISCORD_VOICE = "1";
      cfg.reply = replyConfig({ discordBotToken: "bot-token", authorizedDiscordUserIds: ["1"] });
    });

    /**
     * Starts the loop with the voice channel up before the newer code is offered, so the first check sees it. The loop is
     * returned in an object: an async function that returns the loop's promise would wait until the loop ends.
     */
    async function startWithVoice(live: unknown[]): Promise<{ run: Promise<void> }> {
      codeGate.open = false;
      mocks.startDiscordVoice.mockResolvedValue({
        connections: () => live,
        stop: vi.fn(),
      } as unknown as DiscordVoiceSession);
      const run = pollLoop();
      await runUntil(() => mocks.startDiscordVoice.mock.calls.length > 0);
      await realSleep(1);
      codeGate.open = true;
      // The offers made while the voice channel was still starting do not count toward the waits below.
      mocks.nextDaemonCode.mockClear();
      return { run };
    }

    it("hands over when the voice channel has no connection", async () => {
      const { run } = await startWithVoice([]);
      await runUntil(() => mocks.spawn.mock.calls.length > 0);

      children[0]!.emit("exit", 0, null);
      await run;
    });

    it("waits while the voice channel has one connection, and hands over once it has none", async () => {
      const live: unknown[] = [{}];
      const { run } = await startWithVoice(live);
      await runUntil(() => mocks.nextDaemonCode.mock.calls.length >= 3);

      expect(mocks.loadsInChild).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();

      live.length = 0;
      await runUntil(() => mocks.spawn.mock.calls.length > 0);
      children[0]!.emit("exit", 0, null);
      await run;
    });
  });

  it("keeps its own PID and the cursor the successor saved when the successor exits with code 1", async () => {
    void pollLoop();
    await runUntil(() => children.length === 1);

    // The successor saves the cursor it reached, then exits with code 1.
    writeFileSync(STATE_FILE, JSON.stringify({ ...readJson(STATE_FILE), telegramLastUpdateId: 45 }));
    children[0]!.emit("exit", 1, null);

    await runUntil(() => readLog().includes(`OMC ${NEW_VERSION} did not start; staying on ${RUNNING_VERSION}`));
    expect(readState()).toMatchObject({ isRunning: true, pid: process.pid, telegramLastUpdateId: 45 });
    expect(readJson(PID_FILE)).toMatchObject({ pid: process.pid });
    expect(mocks.rejectDaemonCode).toHaveBeenCalledWith(NEW_VERSION);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it("exits with code 75 under the service once the newer code loads", async () => {
    process.env.OMC_SERVICE = "1";

    await pollLoop();

    expect(process.exit).toHaveBeenCalledWith(75);
    expect(mocks.loadsInChild).toHaveBeenCalledWith(join(NEW_ROOT, "dist", "notifications", "reply-listener.js"));
    expect(mocks.nextDaemonCode).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(readLog()).toContain(`OMC ${NEW_VERSION} is installed; exiting with code 75 so the service starts it`);
    expect(readState()).toMatchObject({ isRunning: false, pid: null });
  });

  it("exits with code 75 under the service without OMC_DAEMON_HANDOFF=1 when the settings change", async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    process.env.OMC_SERVICE = "1";
    // A settings change makes the service start the same version from the installed package.
    mocks.serviceUpdate.mockResolvedValue({ version: RUNNING_VERSION, root: getPackageDir() });

    const run = pollLoop();
    await runUntil(() => vi.mocked(process.exit).mock.calls.length > 0);
    await run;

    expect(process.exit).toHaveBeenCalledWith(75);
    expect(mocks.serviceUpdate).toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(readLog()).toContain("settings.json changed; exiting with code 75 so the service starts it");
    expect(readState()).toMatchObject({ isRunning: false, pid: null });
  });

  it("checks no newer code without OMC_DAEMON_HANDOFF=1", async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    void pollLoop();
    await runUntil(() => readState()?.lastPollAt != null);
    await rounds(3);

    expect(mocks.nextDaemonCode).not.toHaveBeenCalled();
    expect(mocks.serviceUpdate).not.toHaveBeenCalled();
    expect(mocks.loadsInChild).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});

describe("the reply listener without a notification config", () => {
  /** process.exit does not return, so the mock throws to stop the loop where the real exit would. */
  function exitThrows(): void {
    vi.mocked(process.exit).mockImplementationOnce(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  }

  beforeEach(() => {
    cfg.reply = null;
    delete process.env.OMC_SERVICE;
  });

  it("exits with SERVICE_BUSY_EXIT under the service and waits for a settings change", async () => {
    process.env.OMC_SERVICE = "1";
    exitThrows();

    await expect(pollLoop()).rejects.toThrow(`exit ${SERVICE_BUSY_EXIT}`);

    expect(process.exit).toHaveBeenCalledWith(SERVICE_BUSY_EXIT);
    expect(readLog()).toContain("nothing to listen to, the service waits for a settings change");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("exits with code 1 outside the service", async () => {
    exitThrows();

    await expect(pollLoop()).rejects.toThrow("exit 1");

    expect(process.exit).toHaveBeenCalledWith(1);
    expect(readLog()).toContain("ERROR: No notification config found for reply listener, exiting");
  });

  it("exits with SERVICE_BUSY_EXIT from the foreground run under the service", async () => {
    process.env.OMC_SERVICE = "1";
    exitThrows();

    await expect(runReplyListenerForeground()).rejects.toThrow(`exit ${SERVICE_BUSY_EXIT}`);

    expect(process.exit).toHaveBeenCalledWith(SERVICE_BUSY_EXIT);
  });

  it("exits with code 1 from the foreground run outside the service", async () => {
    exitThrows();

    await expect(runReplyListenerForeground()).rejects.toThrow("exit 1");

    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
