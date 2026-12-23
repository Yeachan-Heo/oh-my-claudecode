import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync } from "fs";
import type { EventEmitter } from "events";
import { parseReplyRoutes, type RouteMatch } from "../inbound-router.js";
import { ingressQueuePath } from "../channel-state.js";
import { registerMessage } from "../session-registry.js";
import type { ReplyRoute } from "../types.js";
import {
  deliverRoutedMessages,
  pollTelegram,
  routeDisposition,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";
import { tmuxExec } from "../../cli/tmux-utils.js";

// One fake Telegram endpoint: getUpdates returns the queued updates once, sendMessage is accepted.
const telegram = vi.hoisted(() => ({ updates: [] as unknown[] }));
const sandbox = vi.hoisted(() => ({ root: `${process.env.TMPDIR ?? "/tmp"}/omc-reply-routes-${process.pid}` }));

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & {
        write(chunk: unknown): boolean;
        destroy(): void;
        end(): void;
      };
      req.write = () => true;
      req.destroy = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter() as EventEmitter & { statusCode?: number };
          res.statusCode = 200;
          callback(res);
          const isUpdates = String(options.path).includes("/getUpdates");
          const body = isUpdates ? { ok: true, result: telegram.updates.splice(0) } : { ok: true, result: {} };
          res.emit("data", Buffer.from(JSON.stringify(body)));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

vi.mock("../../utils/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/paths.js")>()),
  getGlobalOmcStateRoot: () => sandbox.root,
}));

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  capturePaneContent: vi.fn(() => "pane content"),
  sendToPane: vi.fn(() => true),
}));

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: vi.fn(() => ""),
}));

describe("routeDisposition: a message accepted into a route names its pane, and a session only for a session route", () => {
  const match = (target: { session?: string; pane?: string }, paneId: string): RouteMatch => ({
    route: {
      platform: "telegram",
      chat: "123",
      target,
      scope: "chat",
      allowFrom: [],
      activation: "always",
      mentionPatterns: [],
      historyLimit: 50,
      maxInjectChars: 4000,
    } as ReplyRoute,
    key: "telegram:123",
    paneId,
  });

  it("names the session of a session route and its pane", () => {
    expect(routeDisposition(match({ session: "s-route-1" }, "%31"))).toEqual({ accepted: true, sessionId: "s-route-1", paneId: "%31" });
  });

  it("names no session for a pane route whose pane the registry does not know", () => {
    expect(routeDisposition(match({ pane: "%32" }, "%32"))).toEqual({ accepted: true, sessionId: undefined, paneId: "%32" });
  });

  it("names no session for a pane route even when the registry holds an entry for its pane", () => {
    registerMessage({
      platform: "telegram",
      messageId: "m-route-33",
      sessionId: "s-route-33",
      tmuxPaneId: "%33",
      tmuxSessionName: "",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
    const disposition = routeDisposition(match({ pane: "%33" }, "%33"));
    expect(disposition).toEqual({ accepted: true, sessionId: undefined, paneId: "%33" });
    expect(disposition.sessionId).toBeUndefined();
  });
});

const ROUTES = parseReplyRoutes([
  { platform: "telegram", chat: "123", target: { pane: "%7" }, allowFrom: ["42"], activation: "always" },
]);

const rateLimiter = { canProceed: () => true } as unknown as Parameters<typeof pollTelegram>[2];

function daemonConfig(): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    pollIntervalMs: 3000,
    maxMessageLength: 500,
    rateLimitPerMinute: 10,
    includePrefix: true,
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: [],
    telegramBotToken: "123:token",
    telegramChatId: "-1",
    routes: ROUTES,
  };
}

function daemonState(): ReplyListenerState {
  return {
    isRunning: true,
    pid: null,
    startedAt: null,
    lastPollAt: null,
    telegramLastUpdateId: null,
    discordLastMessageId: null,
    messagesInjected: 0,
    errors: 0,
  };
}

function update(updateId: number, messageId: number, text: string, fromId: number, chatId = 123) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      chat: { id: chatId },
      from: { id: fromId, username: `user${fromId}` },
      text,
    },
  };
}

// Env that the tests set. Each test saves the values it finds and puts them back after it, so no test depends on an earlier one.
// The registry is read from OMC_TEST_REGISTRY_DIR only while it is set: without it a write goes to the sandbox and a read
// goes to the real state directory, so a reply to a registered message is not found.
const ENV_KEYS = ["OMC_REPLY_ROUTES", "OMC_REPLY_DEBOUNCE_MS", "OMC_TEST_REGISTRY_DIR", "OMC_CHANNELS_OPS"] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  vi.clearAllMocks();
  telegram.updates.length = 0;
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  mkdirSync(sandbox.root, { recursive: true });
  process.env.OMC_TEST_REGISTRY_DIR = sandbox.root;
  process.env.OMC_REPLY_DEBOUNCE_MS = "0";
  process.env.OMC_REPLY_ROUTES = "1";
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("chat routes in the reply listener", () => {
  it("injects a message that is not a reply, from an allowed sender, into the route's pane", async () => {
    telegram.updates.push(update(1, 500, "run tests", 42));
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%7", "[reply:telegram] run tests", true);
    expect(state.messagesInjected).toBe(1);
    expect(state.telegramLastUpdateId).toBe(1);
  });

  it("does not inject a message from a sender outside allowFrom", async () => {
    telegram.updates.push(update(2, 501, "run tests", 99));
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("does not route anything while OMC_REPLY_ROUTES is off", async () => {
    delete process.env.OMC_REPLY_ROUTES;
    telegram.updates.push(update(3, 502, "run tests", 42));
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
  });
});

describe("pane titles for routed sessions", () => {
  // Panes %8 and %9 are used by no other case, so an earlier case does not name them first.
  const ROUTES_TWO = parseReplyRoutes([
    { platform: "telegram", chat: "124", target: { pane: "%8" }, allowFrom: ["42"], activation: "always" },
    { platform: "telegram", chat: "125", target: { pane: "%9" }, allowFrom: ["42"], activation: "always" },
  ]);
  const configWithTwoRoutes = (): ReplyListenerDaemonConfig => ({ ...daemonConfig(), routes: ROUTES_TWO });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("names an empty pane after the first sentence of the first routed request, at most 40 characters", async () => {
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => (args[0] === "display-message" ? "" : ""));
    telegram.updates.push(update(4, 503, "Run the whole test suite now. Then report the result.", 42, 124));
    const state = daemonState();

    await pollTelegram(configWithTwoRoutes(), state, rateLimiter);
    await deliverRoutedMessages(configWithTwoRoutes(), state, rateLimiter);
    await settle();

    expect(tmuxExec).toHaveBeenCalledWith(
      ["select-pane", "-t", "%8", "-T", "Run the whole test suite now"],
      expect.anything(),
    );
  });

  it("keeps a pane title that is already set", async () => {
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => (args[0] === "display-message" ? "my work" : ""));
    telegram.updates.push(update(5, 504, "a second request", 42, 125));
    const state = daemonState();

    await pollTelegram(configWithTwoRoutes(), state, rateLimiter);
    await deliverRoutedMessages(configWithTwoRoutes(), state, rateLimiter);
    // The title is read in a later macrotask: wait until the read happened, so the negative check below is not a race.
    await vi.waitFor(() =>
      expect(tmuxExec).toHaveBeenCalledWith(["display-message", "-p", "-t", expect.any(String), "#{pane_title}"], expect.anything()),
    );
    await settle();

    expect(tmuxExec).not.toHaveBeenCalledWith(expect.arrayContaining(["select-pane"]), expect.anything());
  });
});

describe("the Telegram offset with the ingress queue on", () => {
  beforeEach(() => {
    process.env.OMC_CHANNELS_OPS = "1";
  });

  it("does not advance the offset when the reply cannot be queued", async () => {
    registerMessage({
      platform: "telegram",
      messageId: "500",
      sessionId: "s1",
      tmuxPaneId: "%7",
      tmuxSessionName: "main",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
    // A directory where the queue file belongs makes the queue fail to open, so the enqueue throws
    mkdirSync(ingressQueuePath(), { recursive: true });
    telegram.updates.push({
      update_id: 9,
      message: {
        message_id: 501,
        chat: { id: -1 },
        from: { id: 42, username: "user42" },
        text: "yes",
        reply_to_message: { message_id: 500 },
      },
    });
    const state = daemonState();

    try {
      await pollTelegram(daemonConfig(), state, rateLimiter);
      expect(state.telegramLastUpdateId).toBeNull();
      expect(state.errors).toBe(1);
    } finally {
      rmSync(ingressQueuePath(), { recursive: true, force: true });
    }
  });
});
