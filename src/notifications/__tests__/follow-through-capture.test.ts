import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync } from "fs";
import type { EventEmitter } from "events";
import { openInbox } from "../../features/commitments/inbox.js";
import { clearFeishuTokenCache } from "../feishu.js";
import {
  pollDiscord,
  pollFeishu,
  pollLoop,
  pollTelegram,
  RateLimiter,
  unreadFollowThroughSources,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import type { SlackMessageEvent } from "../slack-socket.js";

// The follow-through capture of the reply listener: a message is stored only from a configured source chat, and on
// every platform only from the chat or senders the listener is authorized for.
const telegram = vi.hoisted(() => ({ updates: [] as unknown[] }));
const followThrough = vi.hoisted(() => ({ invalid: false }));
const slack = vi.hoisted(() => ({
  onEvent: undefined as undefined | ((event: SlackMessageEvent) => void | Promise<void>),
}));
const sandbox = await vi.hoisted(async () => {
  const { homedir } = await import("os");
  const root = `${homedir()}/omc-test-follow-capture-${process.pid}`;
  return { root, ingress: `${root}/ingress.db` };
});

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

vi.mock("../channel-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channel-state.js")>()),
  ingressQueuePath: () => sandbox.ingress,
}));

vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getFollowThroughConfig: () => {
    if (followThrough.invalid) throw new Error("notifications.followThrough.sources must be an array");
    return { ownerId: "42", sources: ["tg:123", "tg:-5", "dc:555", "sl:C1", "lk:oc_1"] };
  },
  getReplyConfig: () => ({
    enabled: true,
    pollIntervalMs: 3000,
    maxMessageLength: 500,
    rateLimitPerMinute: 10,
    includePrefix: true,
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: ["U42"],
    routes: [],
  }),
  getNotificationConfig: () => ({ enabled: true }),
  getReplyListenerPlatformConfig: () => ({
    slackAppToken: "xapp-token",
    slackBotToken: "xoxb-token",
    slackChannelId: "C1",
  }),
}));

vi.mock("../slack-socket.js", () => ({
  SlackSocketClient: class {
    constructor(_config: unknown, onEvent: (event: SlackMessageEvent) => void | Promise<void>) {
      slack.onEvent = onEvent;
    }
    async start(): Promise<void> {}
    stop(): void {}
  },
  addSlackReaction: vi.fn(async () => {}),
}));

const rateLimiter = new RateLimiter(1_000);

function daemonConfig(overrides: Partial<ReplyListenerDaemonConfig> = {}): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    pollIntervalMs: 3000,
    maxMessageLength: 500,
    rateLimitPerMinute: 10,
    includePrefix: true,
    authorizedDiscordUserIds: ["42"],
    authorizedSlackUserIds: [],
    telegramBotToken: "123:token",
    telegramChatId: "123",
    discordBotToken: "discord-token",
    discordChannelId: "555",
    routes: [],
    ...overrides,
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

function telegramUpdate(updateId: number, messageId: number, text: string, fromId: number, chatId: number) {
  return {
    update_id: updateId,
    message: { message_id: messageId, chat: { id: chatId }, from: { id: fromId, username: `user${fromId}` }, text },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Rows of the shared inbox; the file is never deleted, because the listener keeps its connection open. */
function inboxRows() {
  const inbox = openInbox(sandbox.ingress);
  try {
    return inbox.since(0, 1000);
  } finally {
    inbox.close();
  }
}

beforeAll(() => {
  mkdirSync(sandbox.root, { recursive: true });
  process.env.OMC_TEST_REGISTRY_DIR = sandbox.root;
});

beforeEach(() => {
  vi.clearAllMocks();
  telegram.updates.length = 0;
  process.env.OMC_FOLLOW_THROUGH = "1";
});

afterEach(() => {
  delete process.env.OMC_FOLLOW_THROUGH;
  delete process.env.OMC_REPLY_ROUTES;
  vi.unstubAllGlobals();
});

describe("follow-through capture in the reply listener", () => {
  it("stores a Telegram message of the configured chat that is not a reply", async () => {
    const before = inboxRows().length;
    telegram.updates.push(telegramUpdate(1, 500, "wyślę raport", 42, 123));
    await pollTelegram(daemonConfig(), daemonState(), rateLimiter);
    const added = inboxRows().slice(before);
    expect(added).toEqual([
      expect.objectContaining({ channel: "tg", chat: "123", messageId: "500", senderId: "42", text: "wyślę raport" }),
    ]);
  });

  it("does not store a Telegram message from a chat the listener is not configured for", async () => {
    const before = inboxRows().length;
    telegram.updates.push(telegramUpdate(2, 501, "wyślę raport", 43, -5));
    await pollTelegram(daemonConfig(), daemonState(), rateLimiter);
    expect(inboxRows().length).toBe(before);
  });

  it("stores the caption of a Telegram photo when channel media is on", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    try {
      const before = inboxRows().length;
      const update = telegramUpdate(4, 503, "", 42, 123);
      const { text: _text, ...message } = update.message;
      telegram.updates.push({ ...update, message: { ...message, caption: "wyślę raport" } });
      await pollTelegram(daemonConfig(), daemonState(), rateLimiter);
      expect(inboxRows().slice(before).map((row) => [row.messageId, row.text])).toEqual([["503", "wyślę raport"]]);
    } finally {
      delete process.env.OMC_CHANNEL_MEDIA;
    }
  });

  it("stores nothing from Telegram while the switch is off", async () => {
    delete process.env.OMC_FOLLOW_THROUGH;
    const before = inboxRows().length;
    telegram.updates.push(telegramUpdate(3, 502, "wyślę raport", 42, 123));
    await pollTelegram(daemonConfig(), daemonState(), rateLimiter);
    expect(inboxRows().length).toBe(before);
  });

  it("stores a Discord message from an authorized author that is not a reply", async () => {
    const before = inboxRows().length;
    const messages = [{ id: "900", author: { id: "42", username: "owner" }, content: "wyślę raport" }];
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(messages), { status: 200 }));
    await pollDiscord(daemonConfig(), daemonState(), rateLimiter);
    expect(inboxRows().slice(before)).toEqual([
      expect.objectContaining({ channel: "dc", chat: "555", messageId: "900", senderId: "42", text: "wyślę raport" }),
    ]);
  });

  it("does not store a Discord message from an author the listener is not authorized for", async () => {
    const before = inboxRows().length;
    const messages = [{ id: "901", author: { id: "43", username: "colleague" }, content: "wyślę raport" }];
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(messages), { status: 200 }));
    await pollDiscord(daemonConfig(), daemonState(), rateLimiter);
    expect(inboxRows().length).toBe(before);
  });

  it("stores a Feishu message of the configured chat from an authorized sender, with or without a mention", async () => {
    clearFeishuTokenCache();
    const before = inboxRows().length;
    const item = (messageId: string, mentions: unknown[]) => ({
      message_id: messageId,
      msg_type: "text",
      create_time: "1000500",
      chat_id: "oc_1",
      sender: { id: "ou_alice", id_type: "open_id", sender_type: "user" },
      body: { content: JSON.stringify({ text: "wyślę raport" }) },
      mentions,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        if (String(input).includes("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "t-1", expire: 7200 });
        }
        if (String(input).includes("/open-apis/bot/v3/info")) {
          return jsonResponse({ code: 0, msg: "ok", bot: { open_id: "ou_bot" } });
        }
        const items = [item("om_plain", []), item("om_mention", [{ key: "@_user_1", name: "bot" }])];
        return jsonResponse({ code: 0, msg: "success", data: { has_more: false, items } });
      }),
    );
    const config = daemonConfig({
      authorizedFeishuOpenIds: ["ou_alice"],
      feishuAppId: "cli_test",
      feishuAppSecret: "secret_test",
      feishuChatId: "oc_1",
      feishuDomain: "feishu",
    });
    const state: ReplyListenerState = { ...daemonState(), feishuLastCreateTimeMs: 1_000_000, feishuLastMessageIds: [] };
    await pollFeishu(config, state, rateLimiter);
    expect(inboxRows().slice(before).map((row) => [row.channel, row.chat, row.messageId, row.senderId])).toEqual([
      ["lk", "oc_1", "om_plain", "ou_alice"],
      ["lk", "oc_1", "om_mention", "ou_alice"],
    ]);
  });

  it("stores a Feishu message that a chat route takes", async () => {
    clearFeishuTokenCache();
    process.env.OMC_REPLY_ROUTES = "1";
    const before = inboxRows().length;
    const item = (messageId: string, mentions: unknown[]) => ({
      message_id: messageId,
      msg_type: "text",
      create_time: "1000500",
      chat_id: "oc_1",
      sender: { id: "ou_alice", id_type: "open_id", sender_type: "user" },
      body: { content: JSON.stringify({ text: "wyślę raport" }) },
      mentions,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        if (String(input).includes("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "t-1", expire: 7200 });
        }
        if (String(input).includes("/open-apis/bot/v3/info")) {
          return jsonResponse({ code: 0, msg: "ok", bot: { open_id: "ou_bot" } });
        }
        const items = [item("om_routed", [])];
        return jsonResponse({ code: 0, msg: "success", data: { has_more: false, items } });
      }),
    );
    const config = daemonConfig({
      authorizedFeishuOpenIds: ["ou_alice"],
      feishuAppId: "cli_test",
      feishuAppSecret: "secret_test",
      feishuChatId: "oc_1",
      feishuDomain: "feishu",
      routes: [{
        platform: "feishu",
        appId: "cli_test",
        chat: "oc_1",
        target: { pane: "%5" },
        scope: "chat",
        allowFrom: ["ou_alice"],
        activation: "mention",
        mentionPatterns: [],
        historyLimit: 10,
        maxInjectChars: 500,
        visibleReplies: "auto",
      }],
    });
    const state: ReplyListenerState = { ...daemonState(), feishuLastCreateTimeMs: 1_000_000, feishuLastMessageIds: [] };
    await pollFeishu(config, state, rateLimiter);
    expect(inboxRows().slice(before).map((row) => [row.channel, row.chat, row.messageId, row.senderId])).toEqual([
      ["lk", "oc_1", "om_routed", "ou_alice"],
    ]);
  });

  it("stores a Slack message of the configured channel from an authorized user and ignores other users", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: false })));
    const before = inboxRows().length;
    vi.stubGlobal("WebSocket", class {});
    void pollLoop();
    await vi.waitFor(() => expect(slack.onEvent).toBeDefined());
    await slack.onEvent!({ type: "message", channel: "C1", user: "U42", ts: "1700000000.000100", text: "wyślę raport" });
    await slack.onEvent!({ type: "message", channel: "C1", user: "U43", ts: "1700000000.000200", text: "wyślę raport" });
    expect(inboxRows().slice(before)).toEqual([
      expect.objectContaining({ channel: "sl", chat: "C1", messageId: "1700000000.000100", senderId: "U42", text: "wyślę raport" }),
    ]);
  });

  it("names the followThrough sources the listener does not read", () => {
    expect(
      unreadFollowThroughSources({ ownerId: "42", sources: ["tg:123", "tg:-5", "dc:555", "lk:oc_1"] }, daemonConfig()),
    ).toEqual(["tg:-5", "lk:oc_1"]);
  });

  it("does not read Discord or Slack without an authorized sender, and Slack without WebSocket", () => {
    const slackConfig = { slackAppToken: "xapp-token", slackBotToken: "xoxb-token", slackChannelId: "C1" };
    const policy = { ownerId: "42", sources: ["dc:555", "sl:C1"] };
    vi.stubGlobal("WebSocket", class {});
    expect(
      unreadFollowThroughSources(policy, daemonConfig({ ...slackConfig, authorizedDiscordUserIds: [], authorizedSlackUserIds: ["U42"] })),
    ).toEqual(["dc:555"]);
    expect(unreadFollowThroughSources(policy, daemonConfig({ ...slackConfig, authorizedSlackUserIds: [] }))).toEqual(["sl:C1"]);
    vi.stubGlobal("WebSocket", undefined);
    expect(unreadFollowThroughSources(policy, daemonConfig({ ...slackConfig, authorizedSlackUserIds: ["U42"] }))).toEqual(["sl:C1"]);
  });

  it("keeps the reply listener running when the followThrough config is invalid", async () => {
    vi.stubGlobal("WebSocket", class {});
    slack.onEvent = undefined;
    followThrough.invalid = true;
    try {
      void pollLoop();
      await vi.waitFor(() => expect(slack.onEvent).toBeDefined());
    } finally {
      followThrough.invalid = false;
    }
  });
});
