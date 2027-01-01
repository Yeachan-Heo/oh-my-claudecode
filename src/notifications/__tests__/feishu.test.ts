import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SessionMapping } from "../session-registry.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const { stateRoot, consumers } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  return {
    stateRoot: mkdtempSync(join(tmpdir(), "omc-feishu-test-")),
    consumers: [] as Array<{ args: string[]; onEvent: (event: unknown) => void; stderr: (line: string) => void; exit: (code: number) => void; closed: Promise<number | null> }>,
  };
});

vi.mock("../../utils/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/paths.js")>()),
  getGlobalOmcStateRoot: () => stateRoot,
}));
vi.mock("../lark-consume.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lark-consume.js")>()),
  startLarkEventConsumer: vi.fn((options: { args: string[]; onEvent: (event: unknown) => void; onStderr?: (line: string) => void }) => {
    let exit!: (code: number) => void;
    const closed = new Promise<number | null>((resolve) => {
      exit = resolve;
    });
    consumers.push({ args: options.args, onEvent: options.onEvent, stderr: (line) => options.onStderr?.(line), exit, closed });
    return { child: {} as never, closed, stop: () => exit(0) };
  }),
}));
vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const sendToPane = vi.fn((_paneId: string, _text: string, _pressEnter?: boolean) => true);
  return {
    ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
    providerRunningInPaneAsync: vi.fn(async (_paneId: string, _socket?: string): Promise<boolean | null> => true),
    capturePaneContent: vi.fn(() => "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n"),
    sendToPane,
    // Routed replies send through the outcome primitive, which reports through sendToPane: the sends stay counted there.
    sendToPaneOutcome: vi.fn((paneId: string, text: string, pressEnter?: boolean) =>
      sendToPane(paneId, text, pressEnter) ? "delivered" : "not_attempted",
    ),
  };
});
// The real decision writer runs; the spy only records the calls
vi.mock("../../graph/runtime/remote-approval.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../graph/runtime/remote-approval.js")>();
  return { ...actual, writeApprovalDecision: vi.fn(actual.writeApprovalDecision) };
});
vi.mock("../session-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-registry.js")>()),
  lookupByMessageId: vi.fn(),
}));

import {
  deliverRoutedMessages,
  pollFeishu,
  sanitizeReplyInput,
  servedLarkRoutes,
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
import { parseReplyRoutes } from "../inbound-router.js";
import { captureItem, larkRouteName, readItem } from "../lark-inbox.js";
import { approvalDigest, readCard } from "../lark-cards.js";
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
  "OMC_REPLY_ROUTES",
  "OMC_REPLY_TEXT_FILE",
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

/** One im.message.receive_v1 line of `lark-cli event consume`, flat as lark-cli v1.0.101 prints it */
function realtimeEvent(messageId: string, createTime: string) {
  return {
    type: "im.message.receive_v1",
    message_id: messageId,
    chat_id: CHAT,
    message_type: "text",
    sender_id: "ou_alice",
    sender_type: "user",
    content: messageId,
    create_time: createTime,
    reply_to: "om_bot_1",
    mentions: [{ key: "@_user_1", id: "ou_bot", name: "bot" }],
  };
}

/** A gate that waits for its decision: the pending artifact the gate writes before it polls (remote-approval.ts) */
function openGate(runsRoot: string, runId: string, activationId: string): void {
  mkdirSync(join(runsRoot, runId, "approvals", "pending"), { recursive: true });
  writeFileSync(
    join(runsRoot, runId, "approvals", "pending", `${activationId}.json`),
    JSON.stringify({ kind: "approval", run_id: runId, node_id: "node-1", activation_id: activationId, prompt_text: "Deploy?", created_at: "2026-12-18T10:00:00.000Z" }),
  );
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
  patches: Array<{ url: string; body: { content?: string } }>;
}

/**
 * Fake Feishu API: token endpoint, bot info (open_id ou_bot), message reads (`parents` maps a message id to its sender),
 * message history pages in call order, text and card sends, and patches.
 */
function installFeishuFetch(lists: Array<ReturnType<typeof listPage>>, parents: Record<string, string> = {}): FakeFeishu {
  const api: FakeFeishu = { tokenCalls: 0, lists: [], sends: [], patches: [] };
  const queue = [...lists];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        api.tokenCalls++;
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: `t-${api.tokenCalls}`, expire: 7200 });
      }
      if (url.includes("/open-apis/bot/v3/info")) {
        return jsonResponse({ code: 0, msg: "ok", bot: { open_id: "ou_bot" } });
      }
      if (init?.method === "PATCH") {
        api.patches.push({ url, body: JSON.parse(String(init.body)) });
        return jsonResponse({ code: 0, msg: "ok", data: {} });
      }
      if (init?.method === "POST") {
        api.sends.push({ url, body: JSON.parse(String(init.body)) });
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_sent_1" } });
      }
      const read = /\/open-apis\/im\/v1\/messages\/([^/?]+)$/.exec(url);
      if (read) {
        const id = decodeURIComponent(read[1]);
        const sender = parents[id];
        const items = sender === undefined ? [] : [{ message_id: id, mentions: [], sender: { id: sender } }];
        return jsonResponse({ code: 0, msg: "ok", data: { items } });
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
    stopLarkRealtime();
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
    expect(lookupByMessageId).toHaveBeenCalledWith("feishu", "om_bot_1");
    expect(api.sends).toHaveLength(1);
    expect(api.sends[0].body.content).toBe(JSON.stringify({ text: "Injected into Claude Code session." }));
  });

  it("cuts a long reply at maxMessageLength even when the sender types the separator", async () => {
    process.env.OMC_REPLY_TEXT_FILE = "0";
    installFeishuFetch([
      listPage([message({ body: { content: JSON.stringify({ text: `${"x".repeat(600)}\uE000tail` }) } })]),
    ]);

    await pollFeishu(config, freshState(), new RateLimiter(10));

    expect(sendToPane).toHaveBeenCalledTimes(1);
    const injected = vi.mocked(sendToPane).mock.calls[0][1];
    expect(injected.startsWith("[Feishu | ou_alice | oc_chat1 | ")).toBe(true);
    expect(injected).toHaveLength(500);
    expect(injected).not.toContain("tail");
  });

  it("saves a 600-character reply to a file and types the envelope with the path of that file", async () => {
    process.env.OMC_REPLY_TEXT_FILE = "1";
    const projectDir = mkdtempSync(join(tmpdir(), "omc-feishu-reply-"));
    vi.mocked(lookupByMessageId).mockReturnValue({ ...mapping, projectPath: projectDir } as SessionMapping);
    try {
      installFeishuFetch([listPage([message({ body: { content: JSON.stringify({ text: "x".repeat(600) }) } })])]);

      await pollFeishu(config, freshState(), new RateLimiter(10));

      expect(sendToPane).toHaveBeenCalledTimes(1);
      const injected = vi.mocked(sendToPane).mock.calls[0][1];
      expect(injected.startsWith("[Feishu | ou_alice | oc_chat1 | ")).toBe(true);
      expect(injected).toContain("[message: ");
      expect(injected).not.toContain("xxxxx");
      const path = /\[message: (.+?)\] /.exec(injected)?.[1] ?? "";
      expect(path.startsWith(join(projectDir, ".omc", "inbox", "replies"))).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe("x".repeat(600));
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("does not inject the same reply again when a later poll lists it again in the same second", async () => {
    installFeishuFetch([listPage([message()]), listPage([message()])]);
    const state = freshState();

    await pollFeishu(config, state, new RateLimiter(10));
    await pollFeishu(config, state, new RateLimiter(10));

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(state.feishuLastMessageIds).toEqual(["om_msg_1"]);
  });

  it("injects two messages that share a create_time once each and not again on the next poll", async () => {
    const pair = [message({ message_id: "om_msg_1" }), message({ message_id: "om_msg_2" })];
    installFeishuFetch([listPage(pair), listPage(pair)]);
    const state = freshState();

    await pollFeishu(config, state, new RateLimiter(10));
    expect(sendToPane).toHaveBeenCalledTimes(2);
    expect(state.feishuLastMessageIds).toEqual(["om_msg_1", "om_msg_2"]);

    await pollFeishu(config, state, new RateLimiter(10));
    expect(sendToPane).toHaveBeenCalledTimes(2);
  });

  it("injects only the new message when a later poll lists the old one again", async () => {
    const later = message({
      message_id: "om_msg_2",
      create_time: "1000600",
      body: { content: JSON.stringify({ text: "second reply" }) },
    });
    installFeishuFetch([listPage([message()]), listPage([message(), later])]);
    const state = freshState();

    await pollFeishu(config, state, new RateLimiter(10));
    await pollFeishu(config, state, new RateLimiter(10));

    expect(sendToPane).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendToPane).mock.calls[1][1]).toContain("second reply");
    expect(state.feishuLastCreateTimeMs).toBe(1000600);
    expect(state.feishuLastMessageIds).toEqual(["om_msg_2"]);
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
    const elsewhere = mkdtempSync(join(tmpdir(), "omc-feishu-cwd-"));
    const runsRoot = join(elsewhere, "runs");
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    const ref = { runsRoot, runId: "run-1", activationId: "act-1" };
    openGate(runsRoot, "run-1", "act-1");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(elsewhere);
    let result: Awaited<ReturnType<typeof sendFeishu>>;
    try {
      await startLarkRealtime(config, state, limiter);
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
        event_id: "ev-1",
        operator_id: "ou_alice",
        message_id: "om_sent_1",
        chat_id: CHAT,
        action_value: JSON.stringify({ kind: "approval", decision: "approve", digest: approvalDigest(ref, "Approval requested") }),
      });
    } finally {
      cwdClick.mockRestore();
    }
    expect(writeApprovalDecision).toHaveBeenCalledWith(runsRoot, "run-1", "act-1", "approved", "reply:feishu-card");
    expect(readCard(stateRoot, "om_sent_1")?.decided).toBe("approved");

    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("shows no decision when the run already has one: the card loses its buttons and says the gate has a decision", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([]);
    const elsewhere = mkdtempSync(join(tmpdir(), "omc-feishu-refused-"));
    const runsRoot = join(elsewhere, "runs");
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    const ref = { runsRoot, runId: "run-1", activationId: "act-1" };
    openGate(runsRoot, "run-1", "act-1");
    // The run is denied already, through the CLI path
    writeApprovalDecision(runsRoot, "run-1", "act-1", "denied", "cli");

    await startLarkRealtime(config, freshState(), new RateLimiter(10));
    const sent = await sendFeishu(
      { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: CHAT, authorizedOpenIds: ["ou_alice"] },
      { event: "approval-request", sessionId: "session-1", message: "Deploy?", timestamp: "2026-12-18T10:00:00.000Z", approval: ref },
    );
    expect(sent.messageId).toBe("om_sent_1");

    const card = consumers.find((consumer) => consumer.args.includes("card.action.trigger"));
    if (!card) throw new Error("the card consumer did not start");
    card.onEvent({
      event_id: "ev-1",
      operator_id: "ou_alice",
      message_id: "om_sent_1",
      chat_id: CHAT,
      action_value: JSON.stringify({ kind: "approval", decision: "approve", digest: approvalDigest(ref, "Approval requested") }),
    });

    expect(writeApprovalDecision).toHaveBeenLastCalledWith(runsRoot, "run-1", "act-1", "approved", "reply:feishu-card");
    expect(readCard(stateRoot, "om_sent_1")?.decided).toBeUndefined();
    // The card loses its buttons: it says that the gate already has a decision, and no result card is shown
    await vi.waitFor(() => expect(api.patches).toHaveLength(1));
    expect(JSON.stringify(api.patches[0].body)).toContain("Decision already recorded");
    expect(JSON.stringify(api.patches[0].body)).not.toContain("Approve");

    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("does not handle again a message the backlog already read, when the realtime consumer delivers it", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([listPage([message()]), listPage([message()])]);
    const state = freshState();
    const limiter = new RateLimiter(10);

    await startLarkRealtime(config, state, limiter);
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(1));
    realtime.onEvent(realtimeEvent("om_msg_1", "1000500"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sendToPane).toHaveBeenCalledTimes(1);

    realtime.exit(1);
    await realtime.closed;
    await pollFeishu(config, state, limiter);

    // The consumer is down: the poll reads the same message again, and it is not handled a second time
    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
    expect(state.feishuHandledMessageIds).toEqual(["om_msg_1"]);
  });

  it("keeps both ids of two messages with the same create time, and injects a redelivered realtime event once", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([listPage([])]);
    const state = freshState();
    const limiter = new RateLimiter(10);

    await startLarkRealtime(config, state, limiter);
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.onEvent(realtimeEvent("om_a", "1000500"));
    realtime.onEvent(realtimeEvent("om_b", "1000500"));
    realtime.onEvent(realtimeEvent("om_a", "1000500"));
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The events do not move the cursor: only the history read does
    expect(state.feishuLastCreateTimeMs).toBe(1_000_000);
    expect(state.feishuHandledMessageIds).toEqual(["om_a", "om_b"]);

    realtime.exit(1);
    await realtime.closed;
    // The history now holds both messages and a third one: only the third is handled, and the cursor takes all three
    installFeishuFetch([
      listPage([
        message({ message_id: "om_a", create_time: "1000500" }),
        message({ message_id: "om_b", create_time: "1000500" }),
        message({ message_id: "om_c", create_time: "1000500" }),
      ]),
    ]);
    await pollFeishu(config, state, limiter);

    expect(sendToPane).toHaveBeenCalledTimes(3);
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
    expect(state.feishuLastMessageIds).toEqual(["om_a", "om_b", "om_c"]);
  });

  it("does not move the cursor to a realtime event whose create time is zero", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([listPage([])]);
    const state = freshState({ feishuLastCreateTimeMs: 1_000_000 });

    await startLarkRealtime(config, state, new RateLimiter(10));
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.onEvent(realtimeEvent("om_zero", "0"));
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(1));

    expect(state.feishuLastCreateTimeMs).toBe(1_000_000);
    realtime.exit(1);
    await realtime.closed;
  });

  it("takes a reply to a registered notification only when the bot is mentioned, without routes", async () => {
    installFeishuFetch([listPage([message({ message_id: "om_plain_other", mentions: [{ key: "@_user_1", id: { open_id: "ou_carol" }, name: "Carol" }] })])]);
    await pollFeishu(config, freshState(), new RateLimiter(10));
    expect(sendToPane).not.toHaveBeenCalled();

    installFeishuFetch([listPage([message({ message_id: "om_plain_bot" })])]);
    await pollFeishu(config, freshState(), new RateLimiter(10));
    expect(sendToPane).toHaveBeenCalledTimes(1);
  });

  it("drops a Lark route of another chat or app with a warning, instead of keeping it silently", () => {
    const route = { platform: "feishu", appId: "cli_test", chat: CHAT, target: { pane: "%7" }, allowFrom: ["ou_alice"] };
    expect(servedLarkRoutes({ ...config, routes: parseReplyRoutes([{ ...route, chat: "oc_other" }]) })).toEqual([]);
    expect(servedLarkRoutes({ ...config, routes: parseReplyRoutes([{ ...route, appId: "cli_other" }]) })).toEqual([]);
    expect(servedLarkRoutes({ ...config, routes: parseReplyRoutes([route]) })).toHaveLength(1);
  });

  it("restarts the realtime consumer after its exit, after the pause of the first restart", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([listPage([])]);
    vi.useFakeTimers();
    try {
      await startLarkRealtime(config, freshState(), new RateLimiter(10));
      const first = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
      if (!first) throw new Error("the realtime consumer did not start");
      const messageConsumers = () => consumers.filter((consumer) => consumer.args.includes("im.message.receive_v1")).length;
      first.exit(1);
      await first.closed;
      await vi.advanceTimersByTimeAsync(999);
      expect(messageConsumers()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(messageConsumers()).toBe(2));
    } finally {
      stopLarkRealtime();
      vi.useRealTimers();
    }
  });

  describe("Lark chat routes (OMC_REPLY_ROUTES=1)", () => {
    const ROUTE = { platform: "feishu", appId: "cli_test", chat: CHAT, target: { pane: "%7" }, allowFrom: ["ou_alice"] };
    const routedConfig: ReplyListenerDaemonConfig = { ...config, routes: parseReplyRoutes([ROUTE]) };
    const routeName = larkRouteName("cli_test", CHAT);

    beforeEach(() => {
      process.env.OMC_FEISHU_PROVIDER = "1";
      process.env.OMC_REPLY_ROUTES = "1";
      // The batch waits for its debounce on the clock: the test moves the clock past it before delivery
      vi.useFakeTimers({ toFake: ["Date"] });
      // Replies to a registered notification go to the notification path, so no parent is registered here
      vi.mocked(lookupByMessageId).mockReturnValue(null);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Polls one page of the chat, then delivers the routed texts whose debounce has passed */
    async function pollAndDeliver(items: unknown[], parents: Record<string, string> = {}, cfg: ReplyListenerDaemonConfig = routedConfig): Promise<void> {
      installFeishuFetch([listPage(items)], parents);
      const limiter = new RateLimiter(10);
      await pollFeishu(cfg, freshState(), limiter);
      vi.advanceTimersByTime(2_000);
      await deliverRoutedMessages(cfg, freshState(), limiter);
    }

    it("injects nothing for a reply to a person's message or for a mention of another person", async () => {
      await pollAndDeliver(
        [
          message({ message_id: "om_route_human", parent_id: "om_human_1", mentions: [] }),
          message({ message_id: "om_route_other", parent_id: undefined, mentions: [{ key: "@_user_1", id: { open_id: "ou_carol" }, name: "Carol" }] }),
        ],
        { om_human_1: "ou_bob" },
      );
      expect(sendToPane).not.toHaveBeenCalled();
    });

    it("injects a reply to the bot's message, and the inbox item goes captured, then processing", async () => {
      installFeishuFetch([listPage([message({ message_id: "om_route_bot_reply", mentions: [] })])], { om_bot_1: "cli_test" });
      const state = freshState();
      const limiter = new RateLimiter(10);
      await pollFeishu(routedConfig, state, limiter);
      expect(readItem(stateRoot, routeName, "om_route_bot_reply")?.state).toBe("captured");

      vi.advanceTimersByTime(2_000);
      await deliverRoutedMessages(routedConfig, state, limiter);
      expect(sendToPane).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendToPane).mock.calls[0][0]).toBe("%7");
      expect(readItem(stateRoot, routeName, "om_route_bot_reply")?.state).toBe("processing");
    });

    it("injects a message that mentions the bot, without a reply", async () => {
      await pollAndDeliver([message({ message_id: "om_route_mention", parent_id: undefined })]);
      expect(sendToPane).toHaveBeenCalledTimes(1);
    });

    it("injects a message that catch-up captured, once, and marks it processing", async () => {
      captureItem(stateRoot, { kind: "message", messageId: "om_catch", route: routeName, chatId: CHAT, senderId: "ou_alice", text: "use sqlite", createTimeMs: 1000500 });
      await pollAndDeliver([message({ message_id: "om_catch", parent_id: undefined })]);
      expect(sendToPane).toHaveBeenCalledTimes(1);
      expect(readItem(stateRoot, routeName, "om_catch")?.state).toBe("processing");
    });

    it("reads a routed chat without OMC_FEISHU_AUTHORIZED_OPEN_IDS, through the route's own allowFrom", async () => {
      await pollAndDeliver([message({ message_id: "om_route_own", parent_id: undefined })], {}, { ...routedConfig, authorizedFeishuOpenIds: [] });
      expect(sendToPane).toHaveBeenCalledTimes(1);
    });

    it("drops a routed message whose session has no pane, and does not capture it in the inbox", async () => {
      const noPaneConfig: ReplyListenerDaemonConfig = {
        ...config,
        routes: parseReplyRoutes([{ ...ROUTE, target: { session: "s-route-no-pane" } }]),
      };
      await pollAndDeliver([message({ message_id: "om_route_no_pane", parent_id: undefined })], {}, noPaneConfig);
      expect(sendToPane).not.toHaveBeenCalled();
      expect(readItem(stateRoot, routeName, "om_route_no_pane")).toBeNull();
    });

    it("marks an injected item processing before the Lark token read, which fails here", async () => {
      installFeishuFetch([listPage([message({ message_id: "om_route_token", parent_id: undefined })])]);
      const state = freshState();
      const limiter = new RateLimiter(10);
      await pollFeishu(routedConfig, state, limiter);
      clearFeishuTokenCache();
      vi.stubGlobal("fetch", vi.fn(async () => {
        throw new Error("network down");
      }));
      vi.advanceTimersByTime(2_000);
      await deliverRoutedMessages(routedConfig, state, limiter);
      expect(sendToPane).toHaveBeenCalledTimes(1);
      expect(readItem(stateRoot, routeName, "om_route_token")?.state).toBe("processing");
    });
  });

  it("records the decision of an approval typed as '@Bot approve' in a realtime event", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([listPage([])]);
    const runsRoot = mkdtempSync(join(tmpdir(), "omc-feishu-typed-"));
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    openGate(runsRoot, "run-1", "act-1");
    vi.mocked(lookupByMessageId).mockReturnValue({ ...mapping, approvalRef: { runsRoot, runId: "run-1", activationId: "act-1" } } as SessionMapping);

    await startLarkRealtime(config, freshState(), new RateLimiter(10));
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    // lark-cli renders the mention as the bot's name: the event carries the text "@Bot approve"
    realtime.onEvent({ ...realtimeEvent("om_typed_1", "1000500"), content: "@Bot approve", mentions: [{ key: "@_user_1", id: "ou_bot", name: "Bot" }] });

    await vi.waitFor(() => expect(writeApprovalDecision).toHaveBeenCalledWith(runsRoot, "run-1", "act-1", "approved", "reply:feishu"));
    expect(sendToPane).not.toHaveBeenCalled();
    rmSync(runsRoot, { recursive: true, force: true });
  });

  it("does not handle again an older message of the backlog when the realtime consumer delivers it later", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([listPage([message({ message_id: "om_old", create_time: "1000500" }), message({ message_id: "om_new", create_time: "1000600" })])]);
    const state = freshState();

    await startLarkRealtime(config, state, new RateLimiter(10));
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(2));
    expect(state.feishuLastCreateTimeMs).toBe(1000600);

    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.onEvent(realtimeEvent("om_old", "1000500"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sendToPane).toHaveBeenCalledTimes(2);
  });

  it("reads the chat while the realtime consumer is down, and injects a message that arrives then once", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([listPage([])]);
    const state = freshState();
    const limiter = new RateLimiter(10);

    await startLarkRealtime(config, state, limiter);
    await vi.waitFor(() => expect(api.lists).toHaveLength(1));
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.exit(1);
    await realtime.closed;

    installFeishuFetch([listPage([message()])]);
    await pollFeishu(config, state, limiter);
    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(state.feishuLastCreateTimeMs).toBe(1000500);

    installFeishuFetch([listPage([message()])]);
    await pollFeishu(config, state, limiter);
    expect(sendToPane).toHaveBeenCalledTimes(1);
  });

  it("starts the realtime consumer at once when the first history read fails, and the next read takes the message", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    vi.useFakeTimers();
    try {
      const state = freshState();
      await startLarkRealtime(config, state, new RateLimiter(10));
      expect(consumers.some((consumer) => consumer.args.includes("im.message.receive_v1"))).toBe(true);
      await vi.waitFor(() => expect(state.errors).toBe(1));

      installFeishuFetch([listPage([message()])]);
      // The consumer runs, so the history is read every 30 s
      await vi.advanceTimersByTimeAsync(30_000);
      await pollFeishu(config, state, new RateLimiter(10));
      expect(sendToPane).toHaveBeenCalledTimes(1);
    } finally {
      stopLarkRealtime();
      vi.useRealTimers();
    }
  });

  it("keeps a reply when the bot info read fails once: the cursor waits, and the next poll takes it", async () => {
    installFeishuFetch([listPage([message({ message_id: "om_botinfo" })]), listPage([message({ message_id: "om_botinfo" })])]);
    const serve = globalThis.fetch as unknown as (input: string | URL, init?: RequestInit) => Promise<Response>;
    let botInfoCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("/open-apis/bot/v3/info") && botInfoCalls++ === 0) throw new Error("socket reset");
      return serve(input, init);
    }));
    // Another app id: the bot open_id of the other tests is cached per app
    const cfg = { ...config, feishuAppId: "cli_botinfo" };
    const state = freshState();
    const limiter = new RateLimiter(10);

    await pollFeishu(cfg, state, limiter);
    expect(sendToPane).not.toHaveBeenCalled();
    expect(state.feishuLastCreateTimeMs).toBe(1_000_000);

    await pollFeishu(cfg, state, limiter);
    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(state.feishuLastCreateTimeMs).toBe(1000500);
  });

  it("takes a realtime reply that arrives while the bot open_id cannot be read, and injects it once when a later read gets the open_id", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([listPage([message({ message_id: "om_live", create_time: "1000500" })])]);
    const serve = globalThis.fetch as unknown as (input: string | URL, init?: RequestInit) => Promise<Response>;
    // The first two bot info reads fail: the one the history read starts with, and the one a realtime event would make
    let failedBotInfo = 2;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("/open-apis/bot/v3/info") && failedBotInfo > 0) {
        failedBotInfo--;
        throw new Error("socket reset");
      }
      return serve(input, init);
    }));
    // Another app id: the bot open_id of the other tests is cached per app
    const cfg = { ...config, feishuAppId: "cli_botevent" };
    const state = freshState();
    const limiter = new RateLimiter(10);
    // Only the clock is faked, to pass the 30 s of the realtime history read
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await startLarkRealtime(cfg, state, limiter);
      const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
      if (!realtime) throw new Error("the realtime consumer did not start");
      await vi.waitFor(() => expect(state.errors).toBe(1));

      // The event is not taken: its handler would find no open_id to check the mention with, so the history read takes it
      realtime.onEvent(realtimeEvent("om_live", "1000500"));
      await vi.waitFor(() => expect(state.errors).toBe(2));
      expect(sendToPane).not.toHaveBeenCalled();
      expect(state.feishuHandledMessageIds).toBeUndefined();

      vi.advanceTimersByTime(30_000);
      await pollFeishu(cfg, state, limiter);
      expect(sendToPane).toHaveBeenCalledTimes(1);
      expect(api.lists).toHaveLength(1);
      expect(state.feishuHandledMessageIds).toEqual(["om_live"]);
      expect(state.feishuLastCreateTimeMs).toBe(1000500);
    } finally {
      stopLarkRealtime();
      vi.useRealTimers();
    }
  });

  it("gives a history read of many pages a time limit from its last page or handled message, not from its start", async () => {
    installFeishuFetch([]);
    const serve = globalThis.fetch as unknown as (input: string | URL, init?: RequestInit) => Promise<Response>;
    const pages = [
      { code: 0, msg: "success", data: { has_more: true, page_token: "page-2", items: [message({ message_id: "om_page_1", create_time: "1000100" })] } },
      { code: 0, msg: "success", data: { has_more: true, page_token: "page-3", items: [message({ message_id: "om_page_2", create_time: "1000200" })] } },
      listPage([message({ message_id: "om_page_3", create_time: "1000300" })]),
    ];
    // Each page takes 15 s: the read takes 45 s in all, more than its 20 s limit, but no stretch without progress is that long
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("/open-apis/im/v1/messages?") && !String(input).includes("receive_id_type")) {
        await new Promise((resolve) => setTimeout(resolve, 15_000));
        return jsonResponse(pages.shift() ?? listPage([]));
      }
      return serve(input, init);
    }));
    const state = freshState();
    const limiter = new RateLimiter(10);
    vi.useFakeTimers();
    try {
      const read = pollFeishu(config, state, limiter);
      await vi.advanceTimersByTimeAsync(60_000);
      await read;
      expect(sendToPane).toHaveBeenCalledTimes(3);
      expect(state.errors).toBe(0);
      expect(state.feishuLastCreateTimeMs).toBe(1000300);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a realtime event starts a history read that delivers the older reply the consumer missed, with no clock moved", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([
      listPage([]),
      listPage([
        message({ message_id: "om_older", create_time: "1000300", body: { content: JSON.stringify({ text: "older reply" }) } }),
        message({ message_id: "om_newer", create_time: "1000600", body: { content: JSON.stringify({ text: "newer reply" }) } }),
      ]),
    ]);
    const state = freshState();
    const limiter = new RateLimiter(10);

    await startLarkRealtime(config, state, limiter);
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    // The first history read finds nothing: the older reply reached the chat while the consumer missed it
    await vi.waitFor(() => expect(api.lists).toHaveLength(1));

    // The consumer delivers the newer reply; the history read that the event starts delivers the older one
    realtime.onEvent(realtimeEvent("om_newer", "1000600"));
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(2));
    expect(api.lists).toHaveLength(2);
    expect(vi.mocked(sendToPane).mock.calls.some((call) => call[1].includes("older reply"))).toBe(true);
    expect(state.feishuHandledMessageIds).toEqual(["om_newer", "om_older"]);
    expect(state.feishuLastCreateTimeMs).toBe(1000600);
  });

  it("does not record a card click for a gate that is no longer waiting, and sends the card no decision", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([]);
    const elsewhere = mkdtempSync(join(tmpdir(), "omc-feishu-timeout-"));
    const runsRoot = join(elsewhere, "runs");
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    // No pending artifact: the gate timed out and retired it
    const ref = { runsRoot, runId: "run-1", activationId: "act-1" };

    await startLarkRealtime(config, freshState(), new RateLimiter(10));
    const sent = await sendFeishu(
      { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: CHAT, authorizedOpenIds: ["ou_alice"] },
      { event: "approval-request", sessionId: "session-1", message: "Deploy?", timestamp: "2026-12-18T10:00:00.000Z", approval: ref },
    );
    expect(sent.messageId).toBe("om_sent_1");

    const card = consumers.find((consumer) => consumer.args.includes("card.action.trigger"));
    if (!card) throw new Error("the card consumer did not start");
    card.onEvent({
      event_id: "ev-1",
      operator_id: "ou_alice",
      message_id: "om_sent_1",
      chat_id: CHAT,
      action_value: JSON.stringify({ kind: "approval", decision: "approve", digest: approvalDigest(ref, "Approval requested") }),
    });

    expect(writeApprovalDecision).not.toHaveBeenCalledWith(runsRoot, "run-1", "act-1", "approved", "reply:feishu-card");
    expect(readCard(stateRoot, "om_sent_1")?.decided).toBeUndefined();
    // The card loses its buttons and says that the gate no longer waits and recorded no decision
    await vi.waitFor(() => expect(api.patches).toHaveLength(1));
    expect(JSON.stringify(api.patches[0].body)).toContain("no decision was recorded");
    expect(JSON.stringify(api.patches[0].body)).not.toContain("Approve");
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("shows the decided card, and records nothing, when the decision stands and the gate has retired its pending artifact", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([]);
    const elsewhere = mkdtempSync(join(tmpdir(), "omc-feishu-retired-"));
    const runsRoot = join(elsewhere, "runs");
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    const ref = { runsRoot, runId: "run-1", activationId: "act-1" };
    openGate(runsRoot, "run-1", "act-1");

    await startLarkRealtime(config, freshState(), new RateLimiter(10));
    const sent = await sendFeishu(
      { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: CHAT, authorizedOpenIds: ["ou_alice"] },
      { event: "approval-request", sessionId: "session-1", message: "Deploy?", timestamp: "2026-12-18T10:00:00.000Z", approval: ref },
    );
    expect(sent.messageId).toBe("om_sent_1");
    // The run is denied through the CLI; the gate then retires its pending artifact
    writeApprovalDecision(runsRoot, "run-1", "act-1", "denied", "cli");
    rmSync(join(runsRoot, "run-1", "approvals", "pending", "act-1.json"));

    const card = consumers.find((consumer) => consumer.args.includes("card.action.trigger"));
    if (!card) throw new Error("the card consumer did not start");
    card.onEvent({
      event_id: "ev-1",
      operator_id: "ou_alice",
      message_id: "om_sent_1",
      chat_id: CHAT,
      action_value: JSON.stringify({ kind: "approval", decision: "approve", digest: approvalDigest(ref, "Approval requested") }),
    });

    await vi.waitFor(() => expect(api.patches).toHaveLength(1));
    expect(JSON.stringify(api.patches[0].body)).toContain("Decision already recorded");
    expect(writeApprovalDecision).not.toHaveBeenCalledWith(runsRoot, "run-1", "act-1", "approved", "reply:feishu-card");
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("takes a message that arrives while the consumer is silent at the next history read, and handles it once", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const gap = message({ message_id: "om_gap", create_time: "1000500" });
    const api = installFeishuFetch([listPage([]), listPage([gap]), listPage([gap])]);
    const state = freshState();
    const limiter = new RateLimiter(10);
    // Only the clock is faked: the consumer is alive and sends nothing, so the history read decides when the gap is read
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await startLarkRealtime(config, state, limiter);
      const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
      if (!realtime) throw new Error("the realtime consumer did not start");
      await vi.waitFor(() => expect(api.lists).toHaveLength(1));

      // The consumer runs and the last read is recent: the poll reads nothing yet
      await pollFeishu(config, state, limiter);
      expect(api.lists).toHaveLength(1);
      expect(sendToPane).not.toHaveBeenCalled();

      vi.advanceTimersByTime(30_000);
      await pollFeishu(config, state, limiter);
      expect(sendToPane).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendToPane).mock.calls[0][1]).toContain("use sqlite");
      expect(state.feishuLastCreateTimeMs).toBe(1000500);

      // The consumer then delivers the same message: it is not handled again
      realtime.onEvent(realtimeEvent("om_gap", "1000500"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      vi.advanceTimersByTime(30_000);
      await pollFeishu(config, state, limiter);
      expect(sendToPane).toHaveBeenCalledTimes(1);
    } finally {
      stopLarkRealtime();
      vi.useRealTimers();
    }
  });

  it("does not handle again a message the consumer took before a restart of the daemon", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([listPage([])]);
    const state = freshState();
    const limiter = new RateLimiter(10);

    await startLarkRealtime(config, state, limiter);
    const realtime = consumers.find((consumer) => consumer.args.includes("im.message.receive_v1"));
    if (!realtime) throw new Error("the realtime consumer did not start");
    realtime.onEvent(realtimeEvent("om_taken", "1000500"));
    await vi.waitFor(() => expect(sendToPane).toHaveBeenCalledTimes(1));
    stopLarkRealtime();

    // The restarted daemon carries the saved state; the history still holds the message the consumer took
    const restarted = freshState({
      feishuLastCreateTimeMs: state.feishuLastCreateTimeMs,
      feishuLastMessageIds: state.feishuLastMessageIds,
      feishuHandledMessageIds: state.feishuHandledMessageIds,
    });
    installFeishuFetch([listPage([message({ message_id: "om_taken", create_time: "1000500" })])]);
    await pollFeishu(config, restarted, limiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(restarted.feishuLastCreateTimeMs).toBe(1000500);
  });

  it("gives up a history read that hangs at its limit, and the next read still runs", async () => {
    installFeishuFetch([listPage([message()])]);
    const serve = globalThis.fetch as unknown as (input: string | URL, init?: RequestInit) => Promise<Response>;
    let listCalls = 0;
    // The first history read never gets its answer
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/open-apis/im/v1/messages?") && !url.includes("receive_id_type") && ++listCalls === 1) {
        return new Promise<Response>(() => undefined);
      }
      return serve(input, init);
    }));
    const state = freshState();
    const limiter = new RateLimiter(10);
    vi.useFakeTimers();
    try {
      const hung = pollFeishu(config, state, limiter);
      await vi.advanceTimersByTimeAsync(60_000);
      await hung;
      expect(sendToPane).not.toHaveBeenCalled();

      await pollFeishu(config, state, limiter);
      expect(listCalls).toBe(2);
      expect(sendToPane).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the decision that stands on the card of a gate whose activation id has a dot", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    const api = installFeishuFetch([]);
    const elsewhere = mkdtempSync(join(tmpdir(), "omc-feishu-dotted-"));
    const runsRoot = join(elsewhere, "runs");
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    const ref = { runsRoot, runId: "run-1", activationId: "deploy.prod-act0" };
    openGate(runsRoot, "run-1", "deploy.prod-act0");

    await startLarkRealtime(config, freshState(), new RateLimiter(10));
    const sent = await sendFeishu(
      { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: CHAT, authorizedOpenIds: ["ou_alice"] },
      { event: "approval-request", sessionId: "session-1", message: "Deploy?", timestamp: "2026-12-18T10:00:00.000Z", approval: ref },
    );
    expect(sent.messageId).toBe("om_sent_1");
    // The gate takes a decision and retires its pending artifact
    writeApprovalDecision(runsRoot, "run-1", "deploy.prod-act0", "denied", "cli");
    rmSync(join(runsRoot, "run-1", "approvals", "pending", "deploy.prod-act0.json"));

    const card = consumers.find((consumer) => consumer.args.includes("card.action.trigger"));
    if (!card) throw new Error("the card consumer did not start");
    card.onEvent({
      event_id: "ev-1",
      operator_id: "ou_alice",
      message_id: "om_sent_1",
      chat_id: CHAT,
      action_value: JSON.stringify({ kind: "approval", decision: "approve", digest: approvalDigest(ref, "Approval requested") }),
    });

    await vi.waitFor(() => expect(api.patches).toHaveLength(1));
    expect(JSON.stringify(api.patches[0].body)).toContain("Decision already recorded");
    expect(JSON.stringify(api.patches[0].body)).not.toContain("no decision was recorded");
    expect(writeApprovalDecision).not.toHaveBeenCalledWith(runsRoot, "run-1", "deploy.prod-act0", "approved", "reply:feishu-card");
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("tells a reply to a gate that already holds its decision that the decision is recorded, not that none was", async () => {
    const runsRoot = mkdtempSync(join(tmpdir(), "omc-feishu-text-decided-"));
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    vi.mocked(lookupByMessageId).mockReturnValue({ ...mapping, approvalRef: { runsRoot, runId: "run-1", activationId: "act-1" } } as SessionMapping);
    openGate(runsRoot, "run-1", "act-1");
    writeApprovalDecision(runsRoot, "run-1", "act-1", "denied", "cli");
    rmSync(join(runsRoot, "run-1", "approvals", "pending", "act-1.json"));
    const api = installFeishuFetch([listPage([message({ message_id: "om_reply_decided", body: { content: JSON.stringify({ text: "approve" }) } })])]);

    await pollFeishu(config, freshState(), new RateLimiter(10));
    await vi.waitFor(() => expect(api.sends.some((send) => send.body.content.includes("already has a recorded decision"))).toBe(true));
    expect(api.sends.some((send) => send.body.content.includes("no decision was recorded"))).toBe(false);
    expect(writeApprovalDecision).not.toHaveBeenCalledWith(runsRoot, "run-1", "act-1", "approved", "reply:feishu");
    expect(sendToPane).not.toHaveBeenCalled();
    rmSync(runsRoot, { recursive: true, force: true });
  });

  it("tells a reply that its gate no longer waits, and records no decision", async () => {
    const runsRoot = mkdtempSync(join(tmpdir(), "omc-feishu-text-closed-"));
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    vi.mocked(lookupByMessageId).mockReturnValue({ ...mapping, approvalRef: { runsRoot, runId: "run-1", activationId: "act-1" } } as SessionMapping);
    const api = installFeishuFetch([listPage([message({ message_id: "om_reply_closed", body: { content: JSON.stringify({ text: "approve" }) } })])]);

    await pollFeishu(config, freshState(), new RateLimiter(10));
    expect(writeApprovalDecision).not.toHaveBeenCalledWith(runsRoot, "run-1", "act-1", "approved", "reply:feishu");
    await vi.waitFor(() => expect(api.sends.some((send) => send.body.content.includes("no longer waits"))).toBe(true));
    expect(sendToPane).not.toHaveBeenCalled();
    rmSync(runsRoot, { recursive: true, force: true });
  });

  it("stops both realtime consumers when the daemon shuts down", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    consumers.length = 0;
    installFeishuFetch([]);

    await startLarkRealtime(config, freshState(), new RateLimiter(10));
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
