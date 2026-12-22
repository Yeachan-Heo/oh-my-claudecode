import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync } from "fs";
import { hostname } from "os";
import type { EventEmitter } from "events";
import { parseReplyRoutes } from "../inbound-router.js";
import {
  deliverRoutedMessages,
  pollTelegram,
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

  it("names a pane whose title is the host name, writes # as ## and cuts the title at 40 characters", async () => {
    const routes = parseReplyRoutes([
      { platform: "telegram", chat: "126", target: { pane: "%10" }, allowFrom: ["42"], activation: "always" },
    ]);
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => (args[0] === "display-message" ? hostname() : ""));
    telegram.updates.push(update(6, 511, "Check #(id) and then run the whole test suite now", 42, 126));
    const state = daemonState();

    await pollTelegram({ ...daemonConfig(), routes }, state, rateLimiter);
    await deliverRoutedMessages({ ...daemonConfig(), routes }, state, rateLimiter);
    await new Promise((resolve) => setImmediate(resolve));

    expect(tmuxExec).toHaveBeenCalledWith(
      ["select-pane", "-t", "%10", "-T", "Check ##(id) and then run the whole test"],
      expect.anything(),
    );
  });
});

describe("delivery of routed messages", () => {
  it("takes a rate-limit token only for an injection, not for a message kept as context", async () => {
    const routes = parseReplyRoutes([
      {
        platform: "telegram",
        chat: "127",
        target: { pane: "%11" },
        allowFrom: ["42"],
        activation: "mention",
        mentionPatterns: ["@omc_bot"],
      },
    ]);
    const config = { ...daemonConfig(), routes };
    const canProceed = vi.fn(() => true);
    const limiter = { canProceed } as unknown as Parameters<typeof pollTelegram>[2];
    const state = daemonState();

    telegram.updates.push(update(7, 512, "just chatting", 42, 127));
    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);
    expect(canProceed).not.toHaveBeenCalled();
    expect(sendToPane).not.toHaveBeenCalled();

    telegram.updates.push(update(8, 513, "@omc_bot status", 42, 127));
    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);
    expect(canProceed).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledTimes(1);
  });

  it("does not route a message sent before the daemon started, and advances the cursor past it", async () => {
    const routes = parseReplyRoutes([
      { platform: "telegram", chat: "128", target: { pane: "%12" }, allowFrom: ["42"], activation: "always" },
    ]);
    const config = { ...daemonConfig(), routes };
    const old = update(9, 514, "old run", 42, 128);
    (old.message as { date?: number }).date = 1000;
    telegram.updates.push(old);
    const state = { ...daemonState(), startedAt: new Date().toISOString() };

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
    expect(state.telegramLastUpdateId).toBe(9);
  });
});
