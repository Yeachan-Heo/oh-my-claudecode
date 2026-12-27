/**
 * Regression tests for review findings on the reply listener: the Slack gate of processSlackSocketMessage, the daemon's
 * own start identity, the cursors reset across a restart unless switched on, the `--` before literal text in send-keys, and the
 * CLAUDE_CONFIG_DIR forwarded to the daemon.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseReplyRoutes, type InboundMessage } from "../inbound-router.js";
import { pairingPaths } from "../platforms/pairing.js";
import { registerMessage } from "../session-registry.js";
import { registerPlatform, type InboundDisposition, type InboundHandler } from "../platforms/registry.js";
import { ingressQueuePath } from "../channel-state.js";
import { openIngressQueue } from "../ingress-queue.js";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "omc-reply-fixes-"));
  process.env.OMC_HOME = dir;
  return dir;
});

const mocks = vi.hoisted(() => ({
  capturePaneContent: vi.fn(),
  sendToPane: vi.fn(),
  tmuxExec: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cli/tmux-utils.js")>();
  return { ...actual, tmuxExec: mocks.tmuxExec };
});

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>();
  return {
    ...actual,
    providerRunningInPane: vi.fn(() => true),
    capturePaneContent: mocks.capturePaneContent,
    sendToPane: mocks.sendToPane,
    isTmuxAvailable: () => true,
  };
});

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

import { getProcessStartIdentity } from "../../platform/index.js";
import {
  buildReplyInjectionSteps,
  createMinimalDaemonEnv,
  drainIngressQueue,
  processSlackSocketMessage,
  startAdapterInbound,
  RateLimiter,
  recordDaemonStartIdentity,
  sendReplyInjectionSteps,
  SlackConnectionStateTracker,
  startReplyListener,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

const STATE_DIR = join(stateHome, "state");
const STATE_FILE = join(STATE_DIR, "reply-listener-state.json");
const PID_FILE = join(STATE_DIR, "reply-listener.pid");

const configWith = (maxMessageLength: number, includePrefix = false) =>
  ({ includePrefix, maxMessageLength }) as unknown as ReplyListenerDaemonConfig;

beforeAll(() => {
  mkdirSync(STATE_DIR, { recursive: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(PID_FILE, { force: true });
  rmSync(STATE_FILE, { force: true });
});

afterAll(() => {
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
  fakeChatStarted.handler = undefined;
});

describe("Slack messages are injected only from authorized users", () => {
  const slackConfig = {
    includePrefix: false,
    maxMessageLength: 500,
    authorizedSlackUserIds: ["U_OWNER"],
  } as unknown as ReplyListenerDaemonConfig;

  beforeEach(() => {
    mocks.capturePaneContent.mockReturnValue("Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n");
    mocks.sendToPane.mockReturnValue(true);
  });

  const slackMessage = (user: string, text: string): string =>
    JSON.stringify({
      type: "events_api",
      envelope_id: "E1",
      payload: { event: { type: "message", user, text, ts: "1700000000.000100" } },
    });

  const processSlack = async (user: string, config: ReplyListenerDaemonConfig): Promise<boolean> => {
    const connection = new SlackConnectionStateTracker();
    connection.onAuthenticated();
    const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;
    const result = await processSlackSocketMessage(
      slackMessage(user, "hello"),
      connection,
      "%5",
      config,
      state,
      new RateLimiter(10),
    );
    return result.injected;
  };

  it("cuts a long Slack reply at maxMessageLength even when the sender types the separator", async () => {
    const connection = new SlackConnectionStateTracker();
    connection.onAuthenticated();
    const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;
    const text = `${"x".repeat(30)}\uE000tail`;

    await processSlackSocketMessage(
      slackMessage("U_OWNER", text),
      connection,
      "%5",
      { ...slackConfig, maxMessageLength: 20 },
      state,
      new RateLimiter(10),
    );

    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
    expect(mocks.sendToPane).toHaveBeenCalledWith("%5", "x".repeat(20), true);
  });

  it("an authorized user's reply is injected (control)", async () => {
    await expect(processSlack("U_OWNER", slackConfig)).resolves.toBe(true);
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
  });

  it("a user outside authorizedSlackUserIds is rejected and nothing reaches the pane", async () => {
    await expect(processSlack("U_ATTACKER", slackConfig)).resolves.toBe(false);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });

  it("an empty authorizedSlackUserIds rejects every user (fail-closed)", async () => {
    const noOneAllowed = { ...slackConfig, authorizedSlackUserIds: [] } as unknown as ReplyListenerDaemonConfig;
    await expect(processSlack("U_OWNER", noOneAllowed)).resolves.toBe(false);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });

  it("a config without authorizedSlackUserIds rejects every user (fail-closed)", async () => {
    const unset = { includePrefix: false, maxMessageLength: 500 } as unknown as ReplyListenerDaemonConfig;
    await expect(processSlack("U_OWNER", unset)).resolves.toBe(false);
    await expect(processSlack("U_ATTACKER", unset)).resolves.toBe(false);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });

  it("an event without a user (a bot message) is rejected even when the list is not empty", async () => {
    const botMessage = JSON.stringify({
      type: "events_api",
      envelope_id: "E1",
      payload: { event: { type: "message", bot_id: "B_BOT", text: "hello", ts: "1700000000.000100" } },
    });
    const connection = new SlackConnectionStateTracker();
    connection.onAuthenticated();
    const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;
    const result = await processSlackSocketMessage(botMessage, connection, "%5", slackConfig, state, new RateLimiter(10));
    expect(result.injected).toBe(false);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });

  it("a rejected user does not use up a rate-limit token, so the owner's reply still gets through", async () => {
    const connection = new SlackConnectionStateTracker();
    connection.onAuthenticated();
    const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;
    const oneToken = new RateLimiter(1);
    await processSlackSocketMessage(slackMessage("U_ATTACKER", "spam"), connection, "%5", slackConfig, state, oneToken);
    const owner = await processSlackSocketMessage(slackMessage("U_OWNER", "hello"), connection, "%5", slackConfig, state, oneToken);
    expect(owner.injected).toBe(true);
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
  });
});

describe("the daemon records its own start identity", () => {
  const daemonState = (generation: string): ReplyListenerState =>
    ({
      isRunning: true,
      pid: process.pid,
      startedAt: null,
      lastPollAt: null,
      telegramLastUpdateId: null,
      discordLastMessageId: null,
      messagesInjected: 0,
      errors: 0,
      generation,
    }) as ReplyListenerState;

  it("writes it to its state file and PID record", async () => {
    const state = daemonState("gen-1");
    writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, generation: "gen-1" }));
    writeFileSync(STATE_FILE, JSON.stringify(state));

    await recordDaemonStartIdentity(state);

    // getProcessStartIdentity returns null where the platform has no identity; then nothing is recorded.
    const identity = await getProcessStartIdentity(process.pid);
    expect(identity === null || typeof identity === "string").toBe(true);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8")).processStartIdentity).toBe(identity ?? undefined);
    expect(JSON.parse(readFileSync(PID_FILE, "utf-8"))).toEqual({
      pid: process.pid,
      generation: "gen-1",
      processStartIdentity: identity ?? undefined,
    });
  });

  it("a state write after the helper keeps the identity, as the poll loop's later writes do", async () => {
    const state = daemonState("gen-1");
    writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, generation: "gen-1" }));
    writeFileSync(STATE_FILE, JSON.stringify(state));

    await recordDaemonStartIdentity(state);
    writeFileSync(STATE_FILE, JSON.stringify({ ...state, messagesInjected: 1 }, null, 2));

    const identity = await getProcessStartIdentity(process.pid);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({
      messagesInjected: 1,
      processStartIdentity: identity ?? undefined,
    });
  });

  it("leaves both files alone when the PID record names another process", async () => {
    const state = daemonState("gen-1");
    const pidBefore = JSON.stringify({ pid: process.pid + 1, generation: "gen-1" });
    const stateBefore = JSON.stringify(state);
    writeFileSync(PID_FILE, pidBefore);
    writeFileSync(STATE_FILE, stateBefore);

    await recordDaemonStartIdentity(state);

    expect(readFileSync(PID_FILE, "utf-8")).toBe(pidBefore);
    expect(readFileSync(STATE_FILE, "utf-8")).toBe(stateBefore);
  });

  it("leaves both files alone when the PID record carries another daemon generation", async () => {
    const state = daemonState("gen-1");
    const pidBefore = JSON.stringify({ pid: process.pid, generation: "gen-2" });
    const stateBefore = JSON.stringify(state);
    writeFileSync(PID_FILE, pidBefore);
    writeFileSync(STATE_FILE, stateBefore);

    await recordDaemonStartIdentity(state);

    expect(readFileSync(PID_FILE, "utf-8")).toBe(pidBefore);
    expect(readFileSync(STATE_FILE, "utf-8")).toBe(stateBefore);
  });

  it("does not create a state file when there is no PID record", async () => {
    await recordDaemonStartIdentity(daemonState("gen-1"));

    expect(existsSync(PID_FILE)).toBe(false);
    expect(existsSync(STATE_FILE)).toBe(false);
  });
});

const FAKE_ID = "fakechat";

/** A message of the fake chat adapter, from sender 42 unless `overrides` says otherwise. */
const fakeMessage = (overrides: Partial<InboundMessage>): InboundMessage => ({
  platform: FAKE_ID,
  chat: "room-1",
  senderId: "42",
  sender: "alice",
  messageId: "m-1",
  text: "hello",
  ...overrides,
});

/** The environment of the fake chat adapter, its sender and the routes switch, for the tests of one describe. */
function useFakeChatEnv(): void {
  beforeEach(() => {
    process.env.OMC_FAKECHAT = "1";
    process.env.OMC_FAKECHAT_ALLOWED_USERS = "42";
    process.env.OMC_REPLY_ROUTES = "1";
  });
  afterEach(() => {
    delete process.env.OMC_FAKECHAT;
    delete process.env.OMC_FAKECHAT_ALLOWED_USERS;
    delete process.env.OMC_REPLY_ROUTES;
  });
}

/** The handler the daemon gave the fake chat adapter when its inbound loop started. */
const fakeChatStarted: { handler?: InboundHandler } = {};

/**
 * Registers the fake chat adapter. The route parser accepts a platform only while its adapter is registered, so this runs
 * before the routes of a describe are parsed. The registry has no removal: the adapter stays registered for this file, and
 * it starts only while OMC_FAKECHAT=1, which every test of these describes unsets.
 */
function registerFakeChat(): void {
  registerPlatform({
    id: FAKE_ID,
    send: () => Promise.reject(new Error("the fake adapter does not send")),
    startInbound: async (onMessage) => {
      fakeChatStarted.handler = onMessage;
    },
  });
}

/**
 * Starts the daemon's inbound loop (startAdapterInbound with its default handler) over a fake chat adapter that takes
 * input, and returns the function that delivers one message to that adapter.
 */
function startDaemonInbound(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
): (message: InboundMessage) => Promise<InboundDisposition> {
  registerFakeChat();
  fakeChatStarted.handler = undefined;
  startAdapterInbound(config, state, new RateLimiter(100), new AbortController().signal, () => {});
  const onMessage = fakeChatStarted.handler as InboundHandler | undefined;
  if (onMessage === undefined) throw new Error("the fake adapter did not start its inbound loop");
  return async (message) => (await onMessage(message)) as InboundDisposition;
}

describe("a routed message is accepted only when its conversation's activation injects it", () => {
  useFakeChatEnv();
  let config: ReplyListenerDaemonConfig;
  const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

  // parseReplyRoutes rejects a platform without a registered adapter, and describe bodies run before any test.
  beforeAll(() => {
    registerFakeChat();
    config = {
      routes: parseReplyRoutes([
        { platform: FAKE_ID, chat: "room-1", target: { pane: "%61" }, allowFrom: ["42"], activation: "mention", mentionPatterns: ["@omc"] },
      ]),
    } as unknown as ReplyListenerDaemonConfig;
  });

  it("a message without a mention is kept as context and accepts nothing, so the chat gets no waiting entry", async () => {
    const deliver = startDaemonInbound(config, state);
    await expect(deliver(fakeMessage({ messageId: "route-1", text: "no mention here" }))).resolves.toEqual({ accepted: false });
  });

  it("a message with a mention is accepted into the route's pane", async () => {
    const deliver = startDaemonInbound(config, state);
    await expect(deliver(fakeMessage({ messageId: "route-2", text: "@omc run the tests" }))).resolves.toEqual({
      accepted: true,
      paneId: "%61",
    });
  });
});

describe("a message on a route whose session has no pane is accepted by no route", () => {
  useFakeChatEnv();
  let config: ReplyListenerDaemonConfig;
  const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

  // No registry entry names a pane for session s-route-no-pane: the route covers the message and has no pane.
  beforeAll(() => {
    registerFakeChat();
    config = {
      routes: parseReplyRoutes([
        { platform: FAKE_ID, chat: "room-2", target: { session: "s-route-no-pane" }, allowFrom: ["42"], activation: "always" },
      ]),
    } as unknown as ReplyListenerDaemonConfig;
  });

  it("the adapter gets accepted: false, so no waiting entry is made for the message", async () => {
    const deliver = startDaemonInbound(config, state);
    await expect(deliver(fakeMessage({ chat: "room-2", messageId: "route-3", text: "no pane here" }))).resolves.toEqual({
      accepted: false,
    });
  });
});

describe("a message is remembered once its action ends without a failure, and a failed one is tried again", () => {
  useFakeChatEnv();
  const config = { includePrefix: false, maxMessageLength: 500 } as unknown as ReplyListenerDaemonConfig;
  const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

  beforeEach(() => {
    mocks.capturePaneContent.mockReturnValue("Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n");
    mocks.sendToPane.mockReturnValue(true);
    registerMessage({
      platform: FAKE_ID,
      messageId: "bot-root",
      sessionId: "s-fake",
      tmuxPaneId: "%62",
      tmuxSessionName: "",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
  });

  it("a failed injection is released: its redelivery is injected, and a further delivery is a duplicate", async () => {
    const deliver = startDaemonInbound(config, state);
    const reply = fakeMessage({ messageId: "reply-1", replyTo: "bot-root", text: "run it" });
    mocks.sendToPane.mockReturnValueOnce(false);

    await expect(deliver(reply)).resolves.toEqual({ accepted: false });
    await expect(deliver(reply)).resolves.toEqual({ accepted: true, sessionId: "s-fake" });
    const injections = mocks.sendToPane.mock.calls.length;
    await expect(deliver(reply)).resolves.toEqual({ accepted: false });
    expect(mocks.sendToPane.mock.calls.length).toBe(injections);
  });

  it("two copies that arrive together are injected once", async () => {
    const deliver = startDaemonInbound(config, state);
    const reply = fakeMessage({ messageId: "reply-2", replyTo: "bot-root", text: "once" });
    const before = mocks.sendToPane.mock.calls.length;

    const results = await Promise.all([deliver(reply), deliver(reply)]);
    expect(results.filter((result) => result.accepted)).toHaveLength(1);
    expect(mocks.sendToPane.mock.calls.length - before).toBe(1);
  });
});

describe("starting the listener again resets the cursors unless OMC_REPLY_CARRY_CURSORS is 1", () => {
  const PREVIOUS_STATE = {
    isRunning: false,
    pid: null,
    startedAt: null,
    lastPollAt: null,
    telegramLastUpdateId: 4200,
    discordLastMessageId: "123456789012345678",
    feishuLastCreateTimeMs: 1700000000000,
    feishuLastMessageIds: ["om_1"],
    feishuHandledMessageIds: ["om_handled"],
    messagesInjected: 3,
    errors: 0,
  };

  beforeEach(() => {
    writeFileSync(STATE_FILE, JSON.stringify(PREVIOUS_STATE));
    mocks.spawn.mockReturnValue({ pid: 999999, unref: () => {} });
  });

  afterEach(() => {
    delete process.env.OMC_REPLY_CARRY_CURSORS;
  });

  it("default: the cursors start from null, so a restart does not replay the backlog", () => {
    const response = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(response.success).toBe(true);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({
      isRunning: true,
      pid: 999999,
      telegramLastUpdateId: null,
      discordLastMessageId: null,
    });
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8")).feishuLastCreateTimeMs).toBeUndefined();
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8")).feishuLastMessageIds).toBeUndefined();
  });

  it("switch on: telegram, discord and feishu cursors survive startReplyListener", () => {
    process.env.OMC_REPLY_CARRY_CURSORS = "1";

    const response = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(response.success).toBe(true);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({
      isRunning: true,
      pid: 999999,
      telegramLastUpdateId: 4200,
      discordLastMessageId: "123456789012345678",
      feishuLastCreateTimeMs: 1700000000000,
      feishuLastMessageIds: ["om_1"],
      feishuHandledMessageIds: ["om_handled"],
    });
  });

  it("switch on without a previous state: the cursors still start from null", () => {
    process.env.OMC_REPLY_CARRY_CURSORS = "1";
    rmSync(STATE_FILE, { force: true });

    expect(startReplyListener({} as ReplyListenerDaemonConfig).success).toBe(true);

    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({
      telegramLastUpdateId: null,
      discordLastMessageId: null,
    });
  });

  it("switch on with an unreadable previous state: the cursors still start from null", () => {
    process.env.OMC_REPLY_CARRY_CURSORS = "1";
    writeFileSync(STATE_FILE, "{not json");

    expect(startReplyListener({} as ReplyListenerDaemonConfig).success).toBe(true);

    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({
      telegramLastUpdateId: null,
      discordLastMessageId: null,
    });
  });

  it("the other counters start at zero, with and without the switch", () => {
    startReplyListener({} as ReplyListenerDaemonConfig);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({ messagesInjected: 0, errors: 0 });

    process.env.OMC_REPLY_CARRY_CURSORS = "1";
    startReplyListener({} as ReplyListenerDaemonConfig);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({ messagesInjected: 0, errors: 0 });
  });
});

describe("literal reply text starts after -- in send-keys only when it begins with a hyphen", () => {
  it("a reply that begins with a hyphen is passed to tmux after --", () => {
    mocks.tmuxExec.mockReturnValue("");
    const steps = buildReplyInjectionSteps("- use postgres instead", "discord", configWith(500));

    expect(sendReplyInjectionSteps("%5", steps)).toBe(true);
    expect(mocks.tmuxExec).toHaveBeenCalledWith(
      ["send-keys", "-t", "%5", "-l", "--", "- use postgres instead"],
      expect.anything(),
    );
  });

  it.each(["-R", "--force"])("the option-like reply %s is passed after --", (reply) => {
    mocks.tmuxExec.mockReturnValue("");
    const steps = buildReplyInjectionSteps(reply, "discord", configWith(500));

    expect(sendReplyInjectionSteps("%5", steps)).toBe(true);
    expect(mocks.tmuxExec).toHaveBeenCalledWith(["send-keys", "-t", "%5", "-l", "--", reply], expect.anything());
  });

  it("an ordinary reply is passed exactly as on dev, without --", () => {
    mocks.tmuxExec.mockReturnValue("");
    const steps = buildReplyInjectionSteps("approved", "discord", configWith(500));

    expect(sendReplyInjectionSteps("%5", steps)).toBe(true);
    expect(mocks.tmuxExec).toHaveBeenCalledWith(["send-keys", "-t", "%5", "-l", "approved"], expect.anything());
  });
});

describe("the daemon and pair approve share one notify state directory", () => {
  const savedEnv = process.env;

  afterEach(() => {
    process.env = savedEnv;
  });

  /** The pending-file path that pair approve or the daemon resolves under the given environment. */
  function pendingFileUnder(env: NodeJS.ProcessEnv): string {
    process.env = env;
    try {
      return pairingPaths("ntfy").pendingFile;
    } finally {
      process.env = savedEnv;
    }
  }

  /** The environment the daemon is started with when the user runs under `userEnv`. */
  function daemonEnvUnder(userEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    process.env = userEnv;
    try {
      return createMinimalDaemonEnv();
    } finally {
      process.env = savedEnv;
    }
  }

  it.each([
    ["XDG_STATE_HOME", { HOME: "/home/tester", XDG_STATE_HOME: "/srv/xdg-state" }],
    ["OMC_HOME", { HOME: "/home/tester", OMC_HOME: "/srv/omc-home" }],
  ])("the daemon resolves the pending file that pair approve reads when %s is set", (_name, userEnv) => {
    expect(pendingFileUnder(daemonEnvUnder(userEnv))).toBe(pendingFileUnder(userEnv));
  });
});

describe("chat adapters that take input start with the daemon", () => {
  afterEach(() => {
    delete process.env.OMC_TEST_INBOUND;
  });

  it("starts the inbound loop of an active adapter and hands its message to the handler", () => {
    const handlers: Array<(message: InboundMessage) => void> = [];
    const startInbound = vi.fn(async (onMessage: (message: InboundMessage) => void) => {
      handlers.push(onMessage);
    });
    const idleStartInbound = vi.fn(async () => {});
    const unusedSend = vi.fn(async () => {
      throw new Error("send is not used in this test");
    });
    registerPlatform({ id: "test-inbound", send: unusedSend, startInbound });
    registerPlatform({ id: "test-idle", send: unusedSend, startInbound: idleStartInbound });
    process.env.OMC_TEST_INBOUND = "1";
    const handle = vi.fn(async (_message: InboundMessage, _config: unknown, _state: unknown, _limiter: unknown) => ({ accepted: false }));
    const abort = new AbortController();

    startAdapterInbound({} as ReplyListenerDaemonConfig, {} as ReplyListenerState, new RateLimiter(10), abort.signal, vi.fn(), handle);

    expect(startInbound).toHaveBeenCalledTimes(1);
    expect(idleStartInbound).not.toHaveBeenCalled();
    handlers[0]({ chat: "c1", senderId: "u1", sender: "Ann", messageId: "m1", text: "hi" } as unknown as InboundMessage);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle.mock.calls[0][0]).toMatchObject({ platform: "test-inbound", messageId: "m1", text: "hi" });
    abort.abort();
  });
});

/** A durable fake adapter: each of its messages is written to the ingress queue, and its senders are the users in its list. */
const FAKE_QUEUE_ID = "fakequeue";
const durableStarted: { handler?: InboundHandler } = {};

function registerDurableFakeAdapter(): void {
  registerPlatform({
    id: FAKE_QUEUE_ID,
    durableInbound: true,
    send: () => Promise.reject(new Error("the durable fake adapter does not send")),
    startInbound: async (onMessage) => {
      durableStarted.handler = onMessage;
    },
  });
}

type ChatHandle = (
  message: InboundMessage,
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
) => Promise<InboundDisposition>;

describe("a durable chat adapter's message goes to the ingress queue, and a failed injection is retried from it", () => {
  const config = { includePrefix: false, maxMessageLength: 500 } as unknown as ReplyListenerDaemonConfig;
  const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

  /** The message as the platform reports it: the adapter binds it to its own id, so the platform named here is replaced. */
  const durableMessage = (overrides: Partial<InboundMessage>): InboundMessage =>
    fakeMessage({ platform: "spoofed", ...overrides });

  /**
   * Starts the daemon's inbound loop over the durable fake adapter with the chat handler and store given, or the daemon's
   * own when omitted, and returns the function that delivers one message to that adapter.
   */
  function startDurableInbound(handle?: ChatHandle, store?: InboundHandler): InboundHandler {
    durableStarted.handler = undefined;
    startAdapterInbound(config, state, new RateLimiter(100), new AbortController().signal, () => {}, handle, store);
    const onMessage = durableStarted.handler;
    if (onMessage === undefined) throw new Error("the durable fake adapter did not start its inbound loop");
    return onMessage;
  }

  /** The row counts of the ingress queue the daemon writes, read through a second connection to the same file. */
  function queueCounts() {
    const queue = openIngressQueue(ingressQueuePath());
    try {
      return queue.countByState();
    } finally {
      queue.close();
    }
  }

  beforeAll(() => {
    registerDurableFakeAdapter();
  });

  beforeEach(() => {
    process.env.OMC_FAKEQUEUE = "1";
    process.env.OMC_FAKEQUEUE_ALLOWED_USERS = "42";
    mocks.capturePaneContent.mockReturnValue("Claude Code session output");
    mocks.sendToPane.mockReturnValue(true);
  });

  afterEach(() => {
    delete process.env.OMC_FAKEQUEUE;
    delete process.env.OMC_FAKEQUEUE_ALLOWED_USERS;
    vi.useRealTimers();
  });

  it("the message goes to the store bound to the adapter's id, and the chat handler is not called", () => {
    const stored: InboundMessage[] = [];
    const store = vi.fn((message: InboundMessage) => {
      stored.push(message);
    });
    const handle = vi.fn(
      async (
        _message: InboundMessage,
        _config: ReplyListenerDaemonConfig,
        _state: ReplyListenerState,
        _limiter: RateLimiter,
      ): Promise<InboundDisposition> => ({ accepted: false }),
    );

    const deliver = startDurableInbound(handle, store);
    deliver(durableMessage({ messageId: "d-1", text: "stored first" }));

    expect(store).toHaveBeenCalledTimes(1);
    expect(stored[0]).toMatchObject({ platform: FAKE_QUEUE_ID, messageId: "d-1", text: "stored first" });
    expect(handle).not.toHaveBeenCalled();
  });

  it("a message whose injection fails stays pending, and its retry is injected once and marked done", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
    registerMessage({
      platform: FAKE_QUEUE_ID,
      messageId: "bot-root-queue",
      sessionId: "s-queue",
      tmuxPaneId: "%63",
      tmuxSessionName: "",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
    mocks.sendToPane.mockReturnValueOnce(false);
    const deliver = startDurableInbound();

    deliver(durableMessage({ messageId: "d-reply-1", replyTo: "bot-root-queue", text: "run it" }));
    await drainIngressQueue(config, state, new RateLimiter(100));
    expect(queueCounts()).toMatchObject({ pending: 1, done: 0, dead: 0 });

    // The first retry is due one second after the failed attempt (retryDelayMs(1)).
    vi.setSystemTime(new Date("2026-12-23T12:00:01Z"));
    await drainIngressQueue(config, state, new RateLimiter(100));
    expect(queueCounts()).toMatchObject({ pending: 0, done: 1, dead: 0 });
    expect(mocks.sendToPane.mock.results.map((result) => result.value)).toEqual([false, true]);
  });
});

describe("the daemon environment forwards CLAUDE_CONFIG_DIR", () => {
  it("keeps the config directory of the profile that started the listener", () => {
    const configDir = join(stateHome, "claude-config");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      expect(createMinimalDaemonEnv().CLAUDE_CONFIG_DIR).toBe(configDir);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });
});
