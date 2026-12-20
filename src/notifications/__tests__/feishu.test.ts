import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SessionMapping } from "../session-registry.js";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const { stateRoot, consumers } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  return {
    stateRoot: mkdtempSync(join(tmpdir(), "omc-feishu-test-")),
    consumers: [] as Array<{ args: string[]; onEvent: (event: unknown) => void; exit: (code: number) => void; closed: Promise<number | null> }>,
  };
});

vi.mock("../../utils/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/paths.js")>()),
  getGlobalOmcStateRoot: () => stateRoot,
}));
vi.mock("../lark-consume.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lark-consume.js")>()),
  startLarkEventConsumer: vi.fn((options: { args: string[]; onEvent: (event: unknown) => void }) => {
    let exit!: (code: number) => void;
    const closed = new Promise<number | null>((resolve) => {
      exit = resolve;
    });
    consumers.push({ args: options.args, onEvent: options.onEvent, exit, closed });
    return { child: {} as never, closed, stop: () => exit(0) };
  }),
}));
vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  capturePaneContent: vi.fn(() => "> prompt"),
  sendToPane: vi.fn(() => true),
}));
vi.mock("../../graph/runtime/remote-approval.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../graph/runtime/remote-approval.js")>()),
  writeApprovalDecision: vi.fn(),
}));
vi.mock("../session-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-registry.js")>()),
  lookupByMessageId: vi.fn(),
}));

import {
  pollFeishu,
  sanitizeReplyInput,
  startLarkRealtime,
  stopLarkRealtime,
  RateLimiter,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";
import { lookupByMessageId } from "../session-registry.js";
import { sendFeishu } from "../dispatcher.js";
import { buildConfigFromEnv, getReplyListenerPlatformConfig } from "../config.js";
import { clearFeishuTokenCache, getTenantToken } from "../feishu.js";
import { approvalDigest } from "../lark-cards.js";
import { writeApprovalDecision } from "../../graph/runtime/remote-approval.js";
import type { NotificationPayload } from "../types.js";

const CHAT = "oc_chat1";
const ENV_KEYS = [
  "OMC_FEISHU",
  "OMC_FEISHU_APP_ID",
  "OMC_FEISHU_APP_SECRET",
  "OMC_FEISHU_CHAT_ID",
  "OMC_FEISHU_AUTHORIZED_OPEN_IDS",
  "OMC_FEISHU_PROVIDER",
  "OMC_FEISHU_CONSUME",
] as const;

const base = {
  enabled: true,
  pollIntervalMs: 3000,
  maxMessageLength: 500,
  rateLimitPerMinute: 10,
  includePrefix: false,
  authorizedDiscordUserIds: [],
  authorizedSlackUserIds: [],
};

const config: ReplyListenerDaemonConfig = {
  ...base,
  authorizedFeishuOpenIds: ["ou_alice"],
  feishuAppId: "cli_test",
  feishuAppSecret: "secret_test",
  feishuChatId: CHAT,
  feishuDomain: "feishu",
};

const mapping = {
  platform: "feishu",
  messageId: "om_bot_1",
  sessionId: "session-1",
  tmuxPaneId: "%7",
  tmuxSessionName: "work",
  event: "session-end",
  createdAt: "2026-12-18T10:00:00.000Z",
} as SessionMapping;

function freshState(overrides: Partial<ReplyListenerState> = {}): ReplyListenerState {
  return {
    isRunning: true,
    pid: 1,
    startedAt: null,
    lastPollAt: null,
    telegramLastUpdateId: null,
    discordLastMessageId: null,
    messagesInjected: 0,
    errors: 0,
    feishuLastCreateTimeMs: 1_000_000,
    feishuLastMessageIds: [],
    ...overrides,
  };
}

function message(overrides: Record<string, unknown> = {}) {
  return {
    message_id: "om_msg_1",
    msg_type: "text",
    create_time: "1000500",
    chat_id: CHAT,
    sender: { id: "ou_alice", id_type: "open_id", sender_type: "user" },
    body: { content: JSON.stringify({ text: "use sqlite" }) },
    parent_id: "om_bot_1",
    mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }],
    ...overrides,
  };
}

function realtimeEvent(messageId: string, createTime: string) {
  return {
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
      message: {
        message_id: messageId,
        chat_id: CHAT,
        message_type: "text",
        content: JSON.stringify({ text: messageId }),
        create_time: createTime,
        parent_id: "om_bot_1",
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }],
      },
    },
  };
}

function listPage(items: unknown[], code = 0) {
  return { code, msg: code === 0 ? "success" : "invalid token", data: { has_more: false, items } };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

interface FakeFeishu {
  tokenCalls: number;
  lists: URL[];
  sends: Array<{ url: string; body: { receive_id: string; msg_type: string; content: string } }>;
}

/** Fake Feishu API: token endpoint, message history pages (in call order), and text sends. */
function installFeishuFetch(lists: Array<ReturnType<typeof listPage>>): FakeFeishu {
  const api: FakeFeishu = { tokenCalls: 0, lists: [], sends: [] };
  const queue = [...lists];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        api.tokenCalls++;
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: `t-${api.tokenCalls}`, expire: 7200 });
      }
      if (init?.method === "POST") {
        api.sends.push({ url, body: JSON.parse(String(init.body)) });
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_sent_1" } });
      }
      api.lists.push(new URL(url));
      return jsonResponse(queue.shift() ?? listPage([]));
    }),
  );
  return api;
}

describe("Feishu reply channel", () => {
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    clearFeishuTokenCache();
    vi.mocked(sendToPane).mockClear();
    vi.mocked(lookupByMessageId).mockReset();
    vi.mocked(lookupByMessageId).mockReturnValue(mapping);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("injects an authorized reply once, moves the cursor and asks for messages from it in seconds", async () => {
    const api = installFeishuFetch([listPage([message()])]);
    const state = freshState();

    await pollFeishu(config, state, new RateLimiter(10));

    expect(sendToPane).toHaveBeenCalledTimes(1);
    const [paneId, injected] = vi.mocked(sendToPane).mock.calls[0];
    expect(paneId).toBe("%7");
    expect(injected.startsWith("[Feishu | ou_alice | oc_chat1 | ")).toBe(true);
    expect(injected).toContain("use sqlite");
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
    expect(state.feishuLastMessageIds).toEqual(["om_msg_1"]);
    expect(api.lists[0].searchParams.get("start_time")).toBe("1000");
    expect(api.lists[0].searchParams.get("container_id")).toBe(CHAT);
    expect(api.sends).toHaveLength(1);
    expect(api.sends[0].body.content).toBe(JSON.stringify({ text: "Injected into Claude Code session." }));
  });

  it("injects nothing from a sender outside the authorized open_id list and still moves the cursor", async () => {
    installFeishuFetch([
      listPage([message({ sender: { id: "ou_mallory", id_type: "open_id", sender_type: "user" } })]),
    ]);
    const state = freshState();

    await pollFeishu(config, state, new RateLimiter(10));

    expect(sendToPane).not.toHaveBeenCalled();
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
  });

  it("makes no API call when the authorized open_id list is empty", async () => {
    const api = installFeishuFetch([listPage([message()])]);

    await pollFeishu({ ...config, authorizedFeishuOpenIds: [] }, freshState(), new RateLimiter(10));

    expect(api.tokenCalls).toBe(0);
    expect(api.lists).toHaveLength(0);
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("on the first run sets the cursor to now, reads nothing and injects no old message", async () => {
    const api = installFeishuFetch([listPage([message(), message({ message_id: "om_msg_2" }), message({ message_id: "om_msg_3" })])]);
    const state = freshState({ feishuLastCreateTimeMs: null, feishuLastMessageIds: [] });
    const before = Date.now();

    await pollFeishu(config, state, new RateLimiter(10));

    expect(api.lists).toHaveLength(0);
    expect(sendToPane).not.toHaveBeenCalled();
    expect(state.feishuLastCreateTimeMs).toBeGreaterThanOrEqual(before);
    expect(state.feishuLastCreateTimeMs).toBeLessThanOrEqual(Date.now());
  });

  it("ignores messages that do not mention the bot (fallback while the all-messages scope is not granted)", async () => {
    installFeishuFetch([listPage([message({ mentions: [] })])]);
    const state = freshState();

    await pollFeishu(config, state, new RateLimiter(10));

    expect(sendToPane).not.toHaveBeenCalled();
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
  });

  it("passes the reply text through sanitizeReplyInput before it is typed", async () => {
    const text = "run `ls` $(id)";
    installFeishuFetch([listPage([message({ body: { content: JSON.stringify({ text }) } })])]);

    await pollFeishu(config, freshState(), new RateLimiter(10));

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendToPane).mock.calls[0][1]).toContain(sanitizeReplyInput(text));
  });

  it("refreshes the token once and repeats the read once when Feishu reports an invalid token", async () => {
    const api = installFeishuFetch([listPage([], 99991663), listPage([message()])]);

    await pollFeishu(config, freshState(), new RateLimiter(10));

    expect(api.tokenCalls).toBe(2);
    expect(api.lists).toHaveLength(2);
    expect(sendToPane).toHaveBeenCalledTimes(1);
  });

  it("does not repeat the read a second time after a second invalid-token answer", async () => {
    const api = installFeishuFetch([listPage([], 99991663), listPage([], 99991663), listPage([message()])]);

    await pollFeishu(config, freshState(), new RateLimiter(10));

    expect(api.tokenCalls).toBe(2);
    expect(api.lists).toHaveLength(2);
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("calls no API when OMC_FEISHU is unset, even with the app credentials present", async () => {
    process.env.OMC_FEISHU_APP_ID = "cli_test";
    process.env.OMC_FEISHU_APP_SECRET = "secret_test";
    process.env.OMC_FEISHU_CHAT_ID = CHAT;
    process.env.OMC_FEISHU_AUTHORIZED_OPEN_IDS = "ou_alice";
    delete process.env.OMC_FEISHU;
    const api = installFeishuFetch([listPage([message()])]);
    const { feishuAppId, feishuAppSecret, feishuChatId, feishuDomain, authorizedFeishuOpenIds, ...noFeishu } = config;
    void [feishuAppId, feishuAppSecret, feishuChatId, feishuDomain, authorizedFeishuOpenIds];

    await pollFeishu({ ...noFeishu, ...getReplyListenerPlatformConfig(buildConfigFromEnv()) }, freshState(), new RateLimiter(10));

    expect(api.tokenCalls).toBe(0);
    expect(api.lists).toHaveLength(0);

    process.env.OMC_FEISHU = "1";
    expect(getReplyListenerPlatformConfig(buildConfigFromEnv()).feishuAppId).toBe("cli_test");
  });

  it("sendFeishu sends the text as JSON content that keeps quotes intact", async () => {
    const api = installFeishuFetch([]);
    const payload: NotificationPayload = {
      event: "session-end",
      sessionId: "session-1",
      message: 'a"b',
      timestamp: "2026-12-18T10:00:00.000Z",
    };

    const result = await sendFeishu({ enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: CHAT }, payload);

    expect(result).toEqual({ platform: "feishu", success: true, messageId: "om_sent_1" });
    expect(api.sends).toHaveLength(1);
    expect(api.sends[0].url).toContain("receive_id_type=chat_id");
    expect(api.sends[0].body.receive_id).toBe(CHAT);
    expect(api.sends[0].body.content).toBe(JSON.stringify({ text: 'a"b' }));
  });

  it("sends an approval card from another directory and reads its click back from the global state root", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([]);
    const state = freshState();
    const limiter = new RateLimiter(10);
    const ref = { runsRoot: "/runs", runId: "run-1", activationId: "act-1" };
    const elsewhere = mkdtempSync(join(tmpdir(), "omc-feishu-cwd-"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(elsewhere);
    let result: Awaited<ReturnType<typeof sendFeishu>>;
    try {
      startLarkRealtime(config, state, limiter);
      result = await sendFeishu(
        { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: CHAT, authorizedOpenIds: ["ou_alice"] },
        { event: "approval-request", sessionId: "session-1", message: "Deploy?", timestamp: "2026-12-18T10:00:00.000Z", approval: ref },
      );
    } finally {
      cwd.mockRestore();
    }
    expect(result).toEqual({ platform: "feishu", success: true, messageId: "om_sent_1" });

    const card = consumers.find((consumer) => consumer.args.includes("card.action.trigger"));
    if (!card) throw new Error("the card consumer did not start");
    const cwdClick = vi.spyOn(process, "cwd").mockReturnValue(elsewhere);
    try {
      card.onEvent({
        header: { event_id: "ev-1", app_id: "cli_test", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_alice" },
          action: { value: { kind: "approval", decision: "approve", digest: approvalDigest(ref, "Approval requested") } },
          context: { open_chat_id: CHAT, open_message_id: "om_sent_1" },
        },
      });
    } finally {
      cwdClick.mockRestore();
    }
    expect(writeApprovalDecision).toHaveBeenCalledWith("/runs", "run-1", "act-1", "approved", "reply:feishu-card");

    consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"))?.exit(1);
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("does not read again, when polling resumes, a message the realtime consumer already handled", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([listPage([message()])]);
    const state = freshState();
    const limiter = new RateLimiter(10);

    startLarkRealtime(config, state, limiter);
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.onEvent({
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
        message: {
          message_id: "om_msg_1",
          chat_id: CHAT,
          message_type: "text",
          content: JSON.stringify({ text: "use sqlite" }),
          create_time: "1000500",
          parent_id: "om_bot_1",
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }],
        },
      },
    });
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(1));

    realtime.exit(1);
    await realtime.closed;
    await pollFeishu(config, state, limiter);

    expect(api.lists).toHaveLength(1);
    expect(api.lists[0].searchParams.get("start_time")).toBe("1000");
    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
  });

  it("keeps both ids of two realtime events with the same create time and reads nothing again for them", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([
      listPage([message({ message_id: "om_a", create_time: "1000500" }), message({ message_id: "om_b", create_time: "1000500" }), message({ message_id: "om_c", create_time: "1000100" })]),
    ]);
    const state = freshState();
    const limiter = new RateLimiter(10);

    startLarkRealtime(config, state, limiter);
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.onEvent(realtimeEvent("om_a", "1000500"));
    realtime.onEvent(realtimeEvent("om_b", "1000500"));
    realtime.onEvent(realtimeEvent("om_c", "1000100"));
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(3));
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
    expect(state.feishuLastMessageIds).toEqual(["om_a", "om_b"]);

    realtime.exit(1);
    await realtime.closed;
    await pollFeishu(config, state, limiter);

    expect(api.lists).toHaveLength(1);
    expect(sendToPane).toHaveBeenCalledTimes(3);
  });

  it("does not move the cursor to a realtime event whose create time is zero", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const state = freshState({ feishuLastCreateTimeMs: null });

    startLarkRealtime(config, state, new RateLimiter(10));
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.onEvent(realtimeEvent("om_zero", "0"));
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(1));

    expect(state.feishuLastCreateTimeMs).toBeNull();
    realtime.exit(1);
    await realtime.closed;
  });

  it("stops both realtime consumers when the daemon shuts down", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;

    startLarkRealtime(config, freshState(), new RateLimiter(10));
    expect(consumers).toHaveLength(2);
    stopLarkRealtime();

    await expect(consumers[0].closed).resolves.toBe(0);
    await expect(consumers[1].closed).resolves.toBe(0);
  });

  it("caches the tenant token until 300 seconds before its expiry", async () => {
    const api = installFeishuFetch([]);
    const opts = { fetch: globalThis.fetch, appId: "cli_cache", appSecret: "secret_test", domain: "feishu" as const };
    const refreshAt = (7200 - 300) * 1000;

    await getTenantToken({ ...opts, now: 0 });
    await getTenantToken({ ...opts, now: refreshAt - 1 });
    expect(api.tokenCalls).toBe(1);

    await getTenantToken({ ...opts, now: refreshAt });
    expect(api.tokenCalls).toBe(2);
  });
});
