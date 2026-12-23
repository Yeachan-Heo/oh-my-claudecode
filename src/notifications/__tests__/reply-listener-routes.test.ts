import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import type { EventEmitter } from "events";
import { parseReplyRoutes } from "../inbound-router.js";
import { ingressQueuePath } from "../channel-state.js";
import { registerMessage } from "../session-registry.js";
import {
  deliverRoutedMessages,
  pollTelegram,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";
import { tmuxExec } from "../../cli/tmux-utils.js";
import { readRoomEvents } from "../room-events.js";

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

describe("a Telegram photo caption on a route", () => {
  const captionUpdate = {
    update_id: 51,
    message: {
      message_id: 51,
      chat: { id: 123 },
      from: { id: 42, username: "user42" },
      caption: "co tu jest",
      photo: [{ file_id: "ph-1", file_unique_id: "ph-1", file_size: 10, width: 1, height: 1 }],
    },
  };

  /** The texts sent to a pane, in order. */
  const sentTexts = (): string[] => vi.mocked(sendToPane).mock.calls.map((call) => String((call as unknown[])[1]));

  it("is not routed without OMC_CHANNEL_MEDIA=1", async () => {
    vi.mocked(sendToPane).mockClear();
    telegram.updates.push(captionUpdate);

    const state = daemonState();
    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sentTexts().some((text) => text.includes("co tu jest"))).toBe(false);
  });

  it("is routed with OMC_CHANNEL_MEDIA=1", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    try {
      vi.mocked(sendToPane).mockClear();
      telegram.updates.push(captionUpdate);

      const state = daemonState();
      await pollTelegram(daemonConfig(), state, rateLimiter);
      await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

      expect(sentTexts().some((text) => text.includes("co tu jest"))).toBe(true);
    } finally {
      delete process.env.OMC_CHANNEL_MEDIA;
    }
  });
});

const originalRoutes = process.env.OMC_REPLY_ROUTES;

beforeAll(() => {
  mkdirSync(sandbox.root, { recursive: true });
  process.env.OMC_TEST_REGISTRY_DIR = sandbox.root;
  process.env.OMC_REPLY_DEBOUNCE_MS = "0";
});

beforeEach(() => {
  vi.clearAllMocks();
  telegram.updates.length = 0;
  process.env.OMC_REPLY_ROUTES = "1";
});

afterEach(() => {
  if (originalRoutes === undefined) delete process.env.OMC_REPLY_ROUTES;
  else process.env.OMC_REPLY_ROUTES = originalRoutes;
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

  afterEach(() => {
    delete process.env.OMC_CHANNELS_OPS;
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

describe("rooms in the reply listener", () => {
  const roomRoutes = (chat: string) =>
    parseReplyRoutes([{ platform: "telegram", chat, target: { pane: "%7" }, allowFrom: ["42"], activation: "always" }]).map(
      (route) => ({ ...route, visibleReplies: "message_tool" as const }),
    );
  const roomConfig = (chat: string): ReplyListenerDaemonConfig => ({ ...daemonConfig(), routes: roomRoutes(chat) });
  const roomEvents = (chat: string) => readRoomEvents(join(sandbox.root, "rooms"), `telegram:${chat}`, 0).events;

  it("records messages of an allowed sender in the room file and injects nothing", async () => {
    telegram.updates.push(update(10, 600, "one", 42, -100), update(11, 601, "two", 42, -100), update(12, 602, "three", 42, -100));
    const state = daemonState();

    await pollTelegram(roomConfig("-100"), state, rateLimiter);
    await deliverRoutedMessages(roomConfig("-100"), state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
    expect(roomEvents("-100").map((e) => e.text)).toEqual(["one", "two", "three"]);
    expect(state.telegramLastUpdateId).toBe(12);
  });

  it("records nothing from a sender outside allowFrom", async () => {
    telegram.updates.push(update(13, 603, "not allowed", 99, -200));
    const state = daemonState();

    await pollTelegram(roomConfig("-200"), state, rateLimiter);
    await deliverRoutedMessages(roomConfig("-200"), state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
    expect(roomEvents("-200")).toEqual([]);
  });
});
