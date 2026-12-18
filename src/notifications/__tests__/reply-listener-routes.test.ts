import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync } from "fs";
import { parseReplyRoutes } from "../inbound-router.js";
import {
  deliverRoutedMessages,
  pollTelegram,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";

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

const rateLimiter = { canProceed: () => true };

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
