/**
 * The reply listener's handoff to newer installed code (OMC_DAEMON_HANDOFF=1): the start lock, the state a successor
 * takes over (cursors, generation, version), and the environment it is started with. These tests drive the functions the
 * poll loop calls; the loop itself is not run here.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { RUNNING_VERSION } from "../../lib/daemon-code.js";
import { acquireFileLockSync, releaseFileLockSync } from "../../lib/file-lock.js";
import { busyChatCount, queueChatTurn } from "../chat-state.js";
import { InboundBatcher, type InboundBatch, type InboundMessage, type RouteMatch } from "../inbound-router.js";
import {
  adoptCursors,
  launchListener,
  listenerBusy,
  pollFeishu,
  RateLimiter,
  resumeDaemonState,
  startReplyListener,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "omc-reply-handoff-"));
  process.env.OMC_HOME = dir;
  return dir;
});

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>();
  return { ...actual, isTmuxAvailable: () => true };
});

const STATE_DIR = join(stateHome, "state");
const STATE_FILE = join(STATE_DIR, "reply-listener-state.json");
const PID_FILE = join(STATE_DIR, "reply-listener.pid");
const LOG_FILE = join(STATE_DIR, "reply-listener.log");
const START_LOCK = join(STATE_DIR, "reply-listener-start.lock");

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;

/** A child process as spawn returns it: a pid and an unref method. */
const fakeChild = (pid: number) => Object.assign(new EventEmitter(), { pid, unref: () => {} });

/** A PID no process has, so a lock payload that names it has a dead owner. */
const DEAD_PID = 2147483646;

/** A fetch response with a JSON body, as Lark answers. */
const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const savedHandoff = process.env.OMC_DAEMON_HANDOFF;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.spawn.mockReset();
  mocks.spawn.mockReturnValue(fakeChild(999999));
  delete process.env.OMC_DAEMON_HANDOFF;
  delete process.env.OMC_REPLY_CARRY_CURSORS;
  for (const file of [STATE_FILE, PID_FILE, START_LOCK]) rmSync(file, { force: true });
});

afterAll(() => {
  if (savedHandoff === undefined) delete process.env.OMC_DAEMON_HANDOFF;
  else process.env.OMC_DAEMON_HANDOFF = savedHandoff;
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
});

describe("the start lock shared by a start and a handoff", () => {
  it("a start that finds the lock held reports the replacement, starts nothing and writes no state", () => {
    process.env.OMC_DAEMON_HANDOFF = "1";
    const lock = acquireFileLockSync(START_LOCK);
    if (lock === null) throw new Error("the test could not take the start lock");

    try {
      const response = startReplyListener({} as ReplyListenerDaemonConfig);

      expect(response).toEqual({ success: true, message: "Reply listener is being replaced" });
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(existsSync(STATE_FILE)).toBe(false);
    } finally {
      releaseFileLockSync(lock);
    }
  });

  it("a start releases the lock on its way out", () => {
    process.env.OMC_DAEMON_HANDOFF = "1";

    const response = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(response.success).toBe(true);
    expect(response.message).toMatch(/^Reply listener daemon started with PID /);
    expect(existsSync(START_LOCK)).toBe(false);
  });

  it("without OMC_DAEMON_HANDOFF=1 a start takes no lock, so a held lock does not stop it", () => {
    const lock = acquireFileLockSync(START_LOCK);
    if (lock === null) throw new Error("the test could not take the start lock");

    try {
      const response = startReplyListener({} as ReplyListenerDaemonConfig);

      expect(response.message).toMatch(/^Reply listener daemon started with PID /);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    } finally {
      releaseFileLockSync(lock);
    }
  });

  it("a start lock whose owner is dead is taken at once, though the lock is new", () => {
    process.env.OMC_DAEMON_HANDOFF = "1";
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(START_LOCK, JSON.stringify({ pid: DEAD_PID }));

    const response = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(response.message).toMatch(/^Reply listener daemon started with PID /);
    expect(existsSync(START_LOCK)).toBe(false);
  });
});

describe("the version the state records", () => {
  it("a started listener records the running version while OMC_DAEMON_HANDOFF=1", () => {
    process.env.OMC_DAEMON_HANDOFF = "1";

    startReplyListener({} as ReplyListenerDaemonConfig);

    expect(readJson(STATE_FILE).version).toBe(RUNNING_VERSION);
  });

  it("a started listener records no version without the switch", () => {
    startReplyListener({} as ReplyListenerDaemonConfig);

    expect(readJson(STATE_FILE)).not.toHaveProperty("version");
  });

  it("a resumed state takes the running version while the switch is on, and drops an older one while it is off", () => {
    const saved = {
      isRunning: false,
      pid: null,
      startedAt: null,
      lastPollAt: null,
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
      messagesInjected: 0,
      errors: 0,
      version: "0.0.1",
    } as ReplyListenerState;

    process.env.OMC_DAEMON_HANDOFF = "1";
    expect(resumeDaemonState({ ...saved }).version).toBe(RUNNING_VERSION);

    delete process.env.OMC_DAEMON_HANDOFF;
    expect(resumeDaemonState({ ...saved })).not.toHaveProperty("version");
  });
});

describe("a successor launched by a handoff", () => {
  it("the environment given to launchListener reaches the successor, and is kept out of the state and the PID record", () => {
    const secret = "sk-test-handoff-key-7c1d";
    const env = { PATH: process.env.PATH ?? "", ANTHROPIC_API_KEY: secret, OMC_DAEMON_HANDOFF: "1" };
    const carried = {
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
      messagesInjected: 3,
      errors: 1,
    } satisfies Partial<ReplyListenerState>;
    mocks.spawn.mockReturnValue(fakeChild(5555));

    const launched = launchListener("/var/tmp/new-root/dist/notifications/reply-listener.js", env, carried, "999.0.0");

    expect(launched).not.toBeNull();
    const [, , options] = mocks.spawn.mock.calls[0]!;
    expect(options.env.ANTHROPIC_API_KEY).toBe(secret);

    const state = readJson(STATE_FILE);
    expect(state).toMatchObject({
      isRunning: true,
      pid: 5555,
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
      messagesInjected: 3,
      errors: 1,
      version: "999.0.0",
    });
    expect(state.generation).toEqual(expect.any(String));
    expect(readJson(PID_FILE)).toMatchObject({ pid: 5555, generation: state.generation });
    expect(readFileSync(STATE_FILE, "utf-8")).not.toContain(secret);
    expect(readFileSync(PID_FILE, "utf-8")).not.toContain(secret);
  });

  it("starts from zero counters when it is given only the cursors of a saved state", () => {
    mocks.spawn.mockReturnValue(fakeChild(5556));

    launchListener(
      "/var/tmp/new-root/dist/notifications/reply-listener.js",
      { PATH: process.env.PATH ?? "" },
      { telegramLastUpdateId: 7, discordLastMessageId: null },
      undefined,
    );

    expect(readJson(STATE_FILE)).toMatchObject({ telegramLastUpdateId: 7, messagesInjected: 0, errors: 0 });
    expect(readJson(STATE_FILE)).not.toHaveProperty("version");
  });

  it("a spawn that fails after the call is logged, not thrown, and launches nothing", () => {
    const child = Object.assign(new EventEmitter(), { pid: undefined, unref: () => {} });
    mocks.spawn.mockReturnValue(child);

    const launched = launchListener("/var/tmp/new-root/dist/notifications/reply-listener.js", { PATH: process.env.PATH ?? "" }, null, undefined);

    expect(launched).toBeNull();
    expect(() => child.emit("error", new Error("spawn node ENOENT"))).not.toThrow();
    expect(readFileSync(LOG_FILE, "utf-8")).toContain("Listener spawn failed: spawn node ENOENT");
  });

  it("a successor of a handoff runs from the binary and directory it is given", () => {
    mocks.spawn.mockReturnValue(fakeChild(5557));

    launchListener("/var/tmp/new-root/dist/notifications/reply-listener.js", { PATH: process.env.PATH ?? "" }, null, "999.0.0", {
      command: process.execPath,
      cwd: tmpdir(),
    });

    const [command, , options] = mocks.spawn.mock.calls[0]!;
    expect(command).toBe(process.execPath);
    expect(options.cwd).toBe(tmpdir());
  });

  it("a plain launch still runs node from the working directory", () => {
    mocks.spawn.mockReturnValue(fakeChild(5558));

    launchListener("/var/tmp/new-root/dist/notifications/reply-listener.js", { PATH: process.env.PATH ?? "" }, null, undefined);

    const [command, , options] = mocks.spawn.mock.calls[0]!;
    expect(command).toBe("node");
    expect(options.cwd).toBe(process.cwd());
  });
});

describe("cursors after a failed handoff", () => {
  const listener = (cursors: Partial<ReplyListenerState>): ReplyListenerState =>
    ({
      isRunning: true,
      pid: process.pid,
      startedAt: null,
      lastPollAt: null,
      messagesInjected: 0,
      errors: 0,
      ...cursors,
    }) as ReplyListenerState;

  it("takes the cursors a successor saved when they are ahead of the ones in memory", () => {
    const state = listener({ telegramLastUpdateId: 41, discordLastMessageId: "99" });

    adoptCursors(state, listener({ telegramLastUpdateId: 45, discordLastMessageId: "101" }));

    expect(state).toMatchObject({ telegramLastUpdateId: 45, discordLastMessageId: "101" });
  });

  it("keeps the cursors in memory when the saved ones are behind them, or missing", () => {
    const state = listener({ telegramLastUpdateId: 45, discordLastMessageId: "101" });

    adoptCursors(state, listener({ telegramLastUpdateId: 41, discordLastMessageId: "99" }));
    adoptCursors(state, listener({ telegramLastUpdateId: null, discordLastMessageId: null }));

    expect(state).toMatchObject({ telegramLastUpdateId: 45, discordLastMessageId: "101" });
  });

  it("takes the Feishu cursor and its ids of a successor that is ahead, and the handled ids in any case", () => {
    const state = listener({ feishuLastCreateTimeMs: 100, feishuLastMessageIds: ["a"], feishuHandledMessageIds: ["a"] });

    adoptCursors(
      state,
      listener({ feishuLastCreateTimeMs: 120, feishuLastMessageIds: ["m9"], feishuHandledMessageIds: ["m8", "m9"] }),
    );

    expect(state).toMatchObject({
      feishuLastCreateTimeMs: 120,
      feishuLastMessageIds: ["m9"],
      feishuHandledMessageIds: ["a", "m8", "m9"],
    });
  });

  it("keeps the Feishu cursor and its ids when the successor's cursor is behind, but still takes its handled ids", () => {
    const state = listener({ feishuLastCreateTimeMs: 100, feishuLastMessageIds: ["a"], feishuHandledMessageIds: ["a", "b"] });

    adoptCursors(
      state,
      listener({ feishuLastCreateTimeMs: 90, feishuLastMessageIds: ["z"], feishuHandledMessageIds: ["c", "b"] }),
    );

    expect(state).toMatchObject({
      feishuLastCreateTimeMs: 100,
      feishuLastMessageIds: ["a"],
      feishuHandledMessageIds: ["a", "c", "b"],
    });
  });

  it("keeps the newest 500 handled Feishu ids when the two lists are merged", () => {
    const state = listener({ feishuHandledMessageIds: ["old"] });
    const many = Array.from({ length: 600 }, (_, index) => `m${index}`);

    adoptCursors(state, listener({ feishuHandledMessageIds: many }));

    expect(state.feishuHandledMessageIds).toHaveLength(500);
    expect(state.feishuHandledMessageIds?.at(-1)).toBe("m599");
  });
});

describe("work in progress that a handoff must not cut off", () => {
  it("a chat turn counts as busy from its queueing until it settles", async () => {
    const dir = join(stateHome, "chat-busy");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });

    const turn = queueChatTurn(dir, () => gate);
    expect(busyChatCount()).toBe(1);

    open();
    await turn;
    await new Promise((resolve) => setImmediate(resolve));
    expect(busyChatCount()).toBe(0);
  });

  it("a routed message waiting for its debounce, a command waiting to be routed, or put back after a failed delivery, counts as waiting", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now });
    const match = { route: {}, key: "telegram:123", paneId: "%7" } as unknown as RouteMatch;
    const message = {
      platform: "telegram",
      chat: "123",
      senderId: "42",
      sender: "alice",
      messageId: "m1",
      text: "hi",
    } as unknown as InboundMessage;

    expect(batcher.waiting).toBe(0);
    batcher.push({ ...message, messageId: "m0", text: "/status" }, match);
    expect(batcher.waiting).toBe(1);
    expect(batcher.flush()).toHaveLength(1);
    expect(batcher.waiting).toBe(0);

    batcher.push(message, match);
    expect(batcher.waiting).toBe(1);
    clock.now = 1000;
    expect(batcher.flush()).toHaveLength(1);
    expect(batcher.waiting).toBe(0);

    const putBack = { match, messages: [message], text: "hi", attempts: 1 } satisfies InboundBatch;
    batcher.requeue(putBack, 5000);
    expect(batcher.waiting).toBe(1);
    clock.now = 5000;
    expect(batcher.flush()).toHaveLength(1);
    expect(batcher.waiting).toBe(0);
  });
});

describe("Lark history reads a handoff must not cut off", () => {
  it("a history read counts as busy while it waits or fetches, also after its time limit, until it really ends", async () => {
    const config = {
      feishuAppId: "cli_test",
      feishuAppSecret: "secret-test",
      feishuChatId: "oc_test",
      feishuDomain: "feishu",
      authorizedFeishuOpenIds: ["ou_sender"],
    } as ReplyListenerDaemonConfig;
    const state = {
      isRunning: true,
      pid: null,
      startedAt: null,
      lastPollAt: null,
      messagesInjected: 0,
      errors: 0,
      feishuLastCreateTimeMs: 1_000,
    } as ReplyListenerState;

    let messagesRequested!: () => void;
    const requested = new Promise<void>((resolve) => {
      messagesRequested = resolve;
    });
    let finishMessages!: () => void;
    const messagesDone = new Promise<Response>((resolve) => {
      finishMessages = () => resolve(jsonResponse({ code: 0, data: { items: [], has_more: false } }));
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/open-apis/auth/v3/tenant_access_token")) {
          return Promise.resolve(jsonResponse({ code: 0, tenant_access_token: "t-test", expire: 7200 }));
        }
        if (url.includes("/open-apis/bot/v3/info")) {
          return Promise.resolve(jsonResponse({ code: 0, bot: { open_id: "ou_bot" } }));
        }
        // The history request hangs until the test answers it
        messagesRequested();
        return messagesDone;
      }),
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const read = pollFeishu(config, state, new RateLimiter(60));
      await requested;
      expect(listenerBusy()).toBe(true);

      // The time limit gives the read up, but the request is still open: the handoff keeps waiting for it
      await vi.advanceTimersByTimeAsync(20_000);
      await read;
      expect(listenerBusy()).toBe(true);

      vi.useRealTimers();
      finishMessages();
      await vi.waitFor(() => expect(listenerBusy()).toBe(false));
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
