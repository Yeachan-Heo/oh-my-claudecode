import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import type { EventEmitter } from "events";
import { parseReplyRoutes } from "../inbound-router.js";
import {
  deliverRoutedMessages,
  pollTelegram,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { readChatTasks, activeTasks, selectedChatTask } from "../chat-tasks.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";
import { tmuxExec } from "../../cli/tmux-utils.js";

// One fake Telegram endpoint: getUpdates returns the queued updates once, sendMessage is accepted.
const telegram = vi.hoisted(() => ({ updates: [] as unknown[] }));
const sandbox = vi.hoisted(() => ({ root: `${process.env.TMPDIR ?? "/tmp"}/omc-chat-sessions-${process.pid}` }));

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
          const res = new EventEmitter() as EventEmitter & { statusCode?: number; resume(): void };
          res.statusCode = 200;
          res.resume = () => {};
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
  { platform: "telegram", chat: "126", target: { pane: "%7" }, allowFrom: ["42"], activation: "always" },
]);
const STORE = join(sandbox.root, "chat-tasks.json");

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

function update(updateId: number, messageId: number, text: string, fromId: number) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      chat: { id: 126 },
      from: { id: fromId, username: `user${fromId}` },
      text,
    },
  };
}

// Each fake tmux window gets the next pane id, the way tmux numbers new panes.
function fakeTmuxPanes(): void {
  let next = 41;
  vi.mocked(tmuxExec).mockImplementation((args: string[]) =>
    args[0] === "new-window" ? `%${next++}\n` : "",
  );
}

const originalRoutes = process.env.OMC_REPLY_ROUTES;
const originalSessions = process.env.OMC_CHAT_SESSIONS;

beforeAll(() => {
  mkdirSync(sandbox.root, { recursive: true });
  process.env.OMC_TEST_REGISTRY_DIR = sandbox.root;
  process.env.OMC_REPLY_DEBOUNCE_MS = "0";
});

beforeEach(() => {
  vi.clearAllMocks();
  telegram.updates.length = 0;
  rmSync(STORE, { force: true });
  process.env.OMC_REPLY_ROUTES = "1";
  process.env.OMC_CHAT_SESSIONS = "1";
  fakeTmuxPanes();
});

afterEach(() => {
  if (originalRoutes === undefined) delete process.env.OMC_REPLY_ROUTES;
  else process.env.OMC_REPLY_ROUTES = originalRoutes;
  if (originalSessions === undefined) delete process.env.OMC_CHAT_SESSIONS;
  else process.env.OMC_CHAT_SESSIONS = originalSessions;
});

describe("named chat tasks in a routed chat", () => {
  it("runs two named tasks and sends the next message only to the selected one", async () => {
    telegram.updates.push(
      update(601, 601, "/session new a", 42),
      update(602, 602, "/session new b", 42),
      update(603, 603, "/session use a", 42),
      update(604, 604, "hello", 42),
    );
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%41", "[reply:telegram] hello", true);

    const record = readChatTasks(STORE).records[0];
    expect(record).toEqual(expect.objectContaining({ channel: "telegram", chatId: "126", senderId: "42" }));
    expect(activeTasks(record).map((task) => [task.name, task.paneId])).toEqual([
      ["a", "%41"],
      ["b", "%42"],
    ]);
    expect(selectedChatTask(record)?.name).toBe("a");
  });

  it("keeps the route target when the switch is off, and writes no task file", async () => {
    delete process.env.OMC_CHAT_SESSIONS;
    telegram.updates.push(update(605, 605, "/session new a", 42));
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledWith("%7", "[reply:telegram] /session new a", true);
    expect(tmuxExec).not.toHaveBeenCalledWith(expect.arrayContaining(["new-window"]), expect.anything());
    expect(readChatTasks(STORE).records).toEqual([]);
  });

  it("runs no command from a sender outside allowFrom", async () => {
    telegram.updates.push(update(606, 606, "/session new a", 99));
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(tmuxExec).not.toHaveBeenCalledWith(expect.arrayContaining(["new-window"]), expect.anything());
    expect(readChatTasks(STORE).records).toEqual([]);
  });
});
