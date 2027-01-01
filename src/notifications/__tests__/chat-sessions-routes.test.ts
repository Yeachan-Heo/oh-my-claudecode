import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import { parseReplyRoutes, type InboundMessage } from "../inbound-router.js";
import {
  deliverRoutedMessages,
  pollTelegram,
  runChatCommand,
  sendChatCommandReply,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { readChatTasks, activeTasks, selectedChatTask } from "../chat-tasks.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";
import { tmuxExec } from "../../cli/tmux-utils.js";

// One fake Telegram endpoint: getMe returns the bot @omc_bot, getUpdates returns the queued updates once, sendMessage is accepted.
const telegram = vi.hoisted(() => ({ updates: [] as unknown[], written: [] as string[] }));
const tmux = vi.hoisted(() => ({ panes: [] as Array<{ id: string; server: string }> }));
const sandbox = vi.hoisted(() => ({ root: `${process.env.TMPDIR ?? "/tmp"}/omc-chat-sessions-${process.pid}` }));

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as InstanceType<typeof EventEmitter> & {
        write(chunk: unknown): boolean;
        destroy(): void;
        end(chunk?: unknown): void;
      };
      req.write = (chunk: unknown) => {
        telegram.written.push(String(chunk));
        return true;
      };
      req.destroy = () => {};
      req.end = (chunk?: unknown) => {
        if (chunk !== undefined) telegram.written.push(String(chunk));
        setImmediate(() => {
          const res = new EventEmitter() as InstanceType<typeof EventEmitter> & { statusCode?: number; resume(): void };
          res.statusCode = 200;
          res.resume = () => {};
          callback(res);
          const requestPath = String(options.path);
          const body = requestPath.includes("/getUpdates")
            ? { ok: true, result: telegram.updates.splice(0) }
            : requestPath.endsWith("/getMe")
              ? { ok: true, result: { id: 999, is_bot: true, first_name: "OMC", username: "omc_bot" } }
              : { ok: true, result: {} };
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

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const sendToPane = vi.fn((_paneId: string, _text: string, _pressEnter?: boolean) => true);
  return {
    ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
    capturePaneContent: vi.fn(() => "pane content"),
    sendToPane,
    // Routed replies send through the outcome primitive, which reports through sendToPane: the sends stay counted there.
    sendToPaneOutcome: vi.fn((paneId: string, text: string, pressEnter?: boolean) =>
      sendToPane(paneId, text, pressEnter) ? "delivered" : "not_attempted",
    ),
    // The gate of c00277cc04 sends only to a pane whose provider runs; the sandbox has no process table.
    providerRunningInPaneAsync: vi.fn(async (_paneId: string, _socket?: string): Promise<boolean | null> => true),
    listTmuxPanesStrict: vi.fn(() => tmux.panes),
  };
});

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

const SERVER = "4100:1795000000";

// Each fake tmux window gets the next pane id on one fake server, the way tmux numbers new panes. The project directory
// of the route pane is /work/project.
function fakeTmuxPanes(): void {
  let next = 41;
  tmux.panes.length = 0;
  vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
    if (args[0] === "display-message") return "/work/project\n";
    if (args[0] !== "new-window") return "";
    const pane = { id: `%${next++}`, server: SERVER };
    tmux.panes.push(pane);
    return `${SERVER} ${pane.id}\n`;
  });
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
  telegram.written.length = 0;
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

describe("chat command replies go to the platform they came from", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv("OMC_NTFY", "1");
    vi.stubEnv("OMC_NTFY_TOPIC", "omc-alerts");
    vi.stubEnv("OMC_NTFY_TOKEN", "tk_test");
    vi.stubEnv("OMC_NTFY_PUBLISH_TOPIC", "");
    vi.stubEnv("OMC_NTFY_SERVER_URL", "");
    fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // A config with a Slack token: a reply that wrongly went to Slack would reach slack.com.
  const slackConfig = (): ReplyListenerDaemonConfig => ({ ...daemonConfig(), slackBotToken: "xoxb-test-token" });
  const ntfyCommand = (chat: string): InboundMessage => ({
    platform: "ntfy",
    chat,
    senderId: chat,
    sender: chat,
    messageId: "1",
    text: "/sessions",
  });
  const requestUrls = (): string[] => fetchMock.mock.calls.map(([url]) => String(url));

  it("answers /sessions on ntfy with one publication and no request to slack.com", async () => {
    await runChatCommand(slackConfig(), ntfyCommand("omc-alerts"), { kind: "sessions" }, "%7");

    expect(requestUrls()).toEqual(["https://ntfy.sh/omc-alerts"]);
  });

  it("answers the refusal for a dead task on ntfy the same way", async () => {
    await sendChatCommandReply(slackConfig(), ntfyCommand("omc-alerts"), "The task has ended.");

    expect(requestUrls()).toEqual(["https://ntfy.sh/omc-alerts"]);
  });

  it("sends nothing when the command came from a chat other than the publish topic", async () => {
    vi.stubEnv("OMC_NTFY_PUBLISH_TOPIC", "omc-publish");

    await sendChatCommandReply(slackConfig(), ntfyCommand("omc-alerts"), "reply");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers a Lark command as a reply to it, through the Lark app that received it", async () => {
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ code: 0, tenant_access_token: "t-1", expire: 7200 }), { status: 200 }));
    const config = { ...slackConfig(), feishuAppId: "cli_chatreply", feishuAppSecret: "secret" };
    const command = { ...ntfyCommand("oc_1"), platform: "feishu", appId: "cli_chatreply", messageId: "om_1" };

    await sendChatCommandReply(config, command, "reply");

    expect(requestUrls()).toEqual([
      "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
      "https://open.feishu.cn/open-apis/im/v1/messages/om_1/reply",
    ]);
  });

  it("sends nothing for a platform with no registered adapter", async () => {
    await sendChatCommandReply(slackConfig(), { ...ntfyCommand("omc-alerts"), platform: "nosuch" }, "reply");

    expect(fetchMock).not.toHaveBeenCalled();
  });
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

  it("sends a text to the task selected when it was sent, even when a command for another task follows it", async () => {
    telegram.updates.push(
      update(609, 609, "/session new a", 42),
      update(610, 610, "/session new b", 42),
      update(611, 611, "popraw", 42),
      update(612, 612, "/session use a", 42),
    );
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%42", "[reply:telegram] popraw", true);
    expect(selectedChatTask(readChatTasks(STORE).records[0])?.name).toBe("a");
  });

  it("starts a new task in the directory of the route pane", async () => {
    telegram.updates.push(update(613, 613, "/session new a", 42));
    const state = daemonState();

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(tmuxExec).toHaveBeenCalledWith(["display-message", "-p", "-t", "%7", "#{pane_current_path}"], expect.anything());
    const newWindow = vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === "new-window")?.[0];
    expect(newWindow).toEqual(expect.arrayContaining(["-c", "/work/project"]));
  });

  it("when the pane of the selected task is gone, closes the task, tells the sender, and sends the text to no pane", async () => {
    telegram.updates.push(update(614, 614, "/session new a", 42));
    const state = daemonState();
    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);
    tmux.panes.length = 0;
    telegram.updates.push(update(615, 615, "hello", 42));

    await pollTelegram(daemonConfig(), state, rateLimiter);
    await deliverRoutedMessages(daemonConfig(), state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
    expect(telegram.written.join("")).toContain("has ended");
    const record = readChatTasks(STORE).records[0];
    expect(activeTasks(record)).toHaveLength(0);
    expect(record.selected).toBeUndefined();
  });
});

describe("a dead task in a mention chat", () => {
  const MENTION_ROUTES = parseReplyRoutes([
    { platform: "telegram", chat: "126", target: { pane: "%7" }, allowFrom: ["42", "43"], activation: "mention" },
  ]);
  const mentionConfig = (): ReplyListenerDaemonConfig => ({ ...daemonConfig(), routes: MENTION_ROUTES });

  // A message that names the bot: a Telegram mention entity of @omc_bot, which the fake getMe reports as the bot.
  function mentionUpdate(updateId: number, messageId: number, text: string, fromId: number) {
    const base = update(updateId, messageId, text, fromId);
    return { ...base, message: { ...base.message, entities: [{ type: "mention", offset: 0, length: "@omc_bot".length }] } };
  }

  async function deliverPoll(): Promise<void> {
    const state = daemonState();
    await pollTelegram(mentionConfig(), state, rateLimiter);
    await deliverRoutedMessages(mentionConfig(), state, rateLimiter);
  }

  it("a plain message before a mention takes no refusal and closes nothing, the mention gets the refusal", async () => {
    telegram.updates.push(update(701, 701, "/session new a", 42));
    await deliverPoll();
    tmux.panes.length = 0;

    telegram.updates.push(update(702, 702, "hello", 42));
    await deliverPoll();

    expect(sendToPane).not.toHaveBeenCalled();
    expect(telegram.written.join("")).not.toContain("has ended");
    expect(activeTasks(readChatTasks(STORE).records[0])).toHaveLength(1);

    telegram.updates.push(mentionUpdate(703, 703, "@omc_bot status", 42));
    await deliverPoll();

    expect(sendToPane).not.toHaveBeenCalled();
    expect(telegram.written.join("")).toContain("has ended");
    expect(activeTasks(readChatTasks(STORE).records[0])).toHaveLength(0);
  });

  it("keeps the context of another sender for the next mention after a refusal", async () => {
    telegram.updates.push(update(711, 711, "/session new a", 42));
    await deliverPoll();
    tmux.panes.length = 0;

    telegram.updates.push(update(712, 712, "context text", 43));
    await deliverPoll();
    telegram.updates.push(mentionUpdate(713, 713, "@omc_bot status", 42));
    await deliverPoll();
    expect(sendToPane).not.toHaveBeenCalled();

    telegram.updates.push(update(714, 714, "/session new b", 42));
    await deliverPoll();
    telegram.updates.push(mentionUpdate(715, 715, "@omc_bot again", 42));
    await deliverPoll();

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%42", expect.stringContaining("context text"), true);
    expect(sendToPane).toHaveBeenCalledWith("%42", expect.stringContaining("@omc_bot again"), true);
  });
});
