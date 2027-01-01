import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { hostname } from "os";
import { request as httpsRequest } from "https";
import type { EventEmitter } from "events";
import { parseReplyRoutes, type InboundMessage, type RouteMatch } from "../inbound-router.js";
import { registerMessage } from "../session-registry.js";
import type { ReplyRoute } from "../types.js";
import { ingressQueuePath } from "../channel-state.js";
import {
  createMinimalDaemonEnv,
  deliverRoutedMessages,
  drainIngressQueue,
  takeAgentCredentials,
  pollDiscord,
  resetBotIdentitiesForTests,
  pollTelegram,
  routeDisposition,
  RateLimiter,
  handleAdapterMessage,
  routeInbound,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { sendToPane, sendToPaneOutcome } from "../../features/rate-limit-wait/tmux-detector.js";
import { tmuxExec } from "../../cli/tmux-utils.js";
import { readRoomEvents } from "../room-events.js";
import { openIngressQueue } from "../ingress-queue.js";
import { ADAPTER_INBOUND_KIND } from "../platforms/durable-inbound.js";
import { platformSwitchName } from "../platforms/registry.js";

// One fake Telegram endpoint: getUpdates returns up to 100 queued updates per call, as Telegram does, getMe returns @omc_bot (id 999), sendMessage is accepted.
const telegram = vi.hoisted(() => ({ updates: [] as unknown[], meFails: false, sent: [] as string[] }));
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
      req.write = (chunk: unknown) => {
        telegram.sent.push(String(chunk));
        return true;
      };
      req.destroy = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter() as EventEmitter & { statusCode?: number; resume(): void };
          res.statusCode = telegram.meFails && String(options.path).endsWith("/getMe") ? 500 : 200;
          // The sendMessage confirmation drains its response with resume(); the fake response has no stream to pause.
          res.resume = () => {};
          callback(res);
          const path = String(options.path);
          const body = path.includes("/getUpdates")
            ? { ok: true, result: telegram.updates.splice(0, 100) }
            : path.endsWith("/getMe")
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
    providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
    capturePaneContent: vi.fn(() => "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n"),
    sendToPane,
    // Routed replies send through the outcome primitive, which reports through sendToPane: the sends stay counted there.
    sendToPaneOutcome: vi.fn((paneId: string, text: string, pressEnter?: boolean) =>
      sendToPane(paneId, text, pressEnter) ? "delivered" : "not_attempted",
    ),
  };
});

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: vi.fn(() => ""),
}));

describe("routeDisposition: a message accepted into a route names its pane, and a session only for a session route", () => {
  let previousRegistryDir: string | undefined;
  beforeEach(() => {
    // Read per test, not when the describe is defined: the file's beforeAll sets the sandbox override after that.
    previousRegistryDir = process.env.OMC_TEST_REGISTRY_DIR;
    mkdirSync(sandbox.root, { recursive: true });
    process.env.OMC_TEST_REGISTRY_DIR = sandbox.root;
  });
  afterEach(() => {
    if (previousRegistryDir === undefined) delete process.env.OMC_TEST_REGISTRY_DIR;
    else process.env.OMC_TEST_REGISTRY_DIR = previousRegistryDir;
  });

  const match = (target: { session?: string; pane?: string }, paneId: string): RouteMatch & { paneId: string } => ({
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
      visibleReplies: "auto",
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

const rateLimiter = { canProceed: () => true, hasCapacity: () => true, record: () => {} } as unknown as Parameters<typeof pollTelegram>[2];

describe("RateLimiter", () => {
  it("takes no slot on hasCapacity, so a check whose message fails to queue keeps the slot", () => {
    const limiter = new RateLimiter(2);
    for (let i = 0; i < 10; i++) expect(limiter.hasCapacity()).toBe(true);
    limiter.record();
    limiter.record();
    expect(limiter.hasCapacity()).toBe(false);
    expect(limiter.canProceed()).toBe(false);
  });
});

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
    authorizedTelegramUserIds: ["42"],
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
  telegram.meFails = false;
  resetBotIdentitiesForTests();
  process.env.OMC_REPLY_ROUTES = "1";
});

afterEach(() => {
  if (originalRoutes === undefined) delete process.env.OMC_REPLY_ROUTES;
  else process.env.OMC_REPLY_ROUTES = originalRoutes;
});

describe("provider credentials of the X agent", () => {
  const KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"];
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

  beforeEach(() => {
    for (const key of KEYS) process.env[key] = `value-of-${key}`;
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("gives the daemon the credentials only when reply.x is enabled", () => {
    const off = createMinimalDaemonEnv(false);
    const on = createMinimalDaemonEnv(true);
    for (const key of KEYS) {
      expect(off[key]).toBeUndefined();
      expect(on[key]).toBe(`value-of-${key}`);
    }
  });

  it("takes the credentials out of the daemon's environment, so no other child inherits them", () => {
    expect(takeAgentCredentials()).toEqual(Object.fromEntries(KEYS.map((key) => [key, `value-of-${key}`])));
    for (const key of KEYS) expect(process.env[key]).toBeUndefined();
  });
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

  it("in a group, injects a message from a listed sender into the route's pane and not one from another sender", async () => {
    const config: ReplyListenerDaemonConfig = {
      ...daemonConfig(),
      routes: parseReplyRoutes([{ platform: "telegram", chat: "-1", target: { pane: "%97" }, allowFrom: ["42"], activation: "always" }]),
    };
    telegram.updates.push(update(3, 502, "run tests", 42, -1), update(4, 503, "delete logs", 99, -1));
    const state = daemonState();

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%97", "[reply:telegram] run tests", true);
  });

  it("does not read getMe while no route is configured", async () => {
    telegram.updates.push(update(40, 506, "run tests", 42));
    const config: ReplyListenerDaemonConfig = { ...daemonConfig(), routes: [] };

    await pollTelegram(config, daemonState(), rateLimiter);

    expect(getMeCalls()).toBe(0);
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

  it("does not route messages sent before the daemon started on any page of a backlog over 100 updates", async () => {
    const routes = parseReplyRoutes([
      { platform: "telegram", chat: "132", target: { pane: "%16" }, allowFrom: ["42"], activation: "always" },
    ]);
    const config = { ...daemonConfig(), routes };
    for (let id = 101; id <= 205; id++) {
      const old = update(id, 600 + id, `old ${id}`, 42, 132);
      (old.message as { date?: number }).date = 1000;
      telegram.updates.push(old);
    }
    const fresh = withFields(update(300, 700, "fresh run", 42, 132), { date: Math.floor(Date.now() / 1000) });
    telegram.updates.push(fresh);
    const state = { ...daemonState(), startedAt: new Date(Date.now() - 10_000).toISOString() };

    // First poll takes updates 101-200 (the first page), the second takes 201-205 and the fresh message.
    await pollTelegram(config, state, rateLimiter);
    expect(state.telegramLastUpdateId).toBe(200);
    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%16", expect.stringContaining("fresh run"), true);
    expect(state.telegramLastUpdateId).toBe(300);
  });
});

const BOT_ACCOUNT = { id: 999, is_bot: true, first_name: "OMC", username: "omc_bot" };
const OTHER_BOT_ACCOUNT = { id: 555, is_bot: true, first_name: "Other", username: "other_bot" };

function withFields(base: ReturnType<typeof update>, fields: Record<string, unknown>) {
  return { ...base, message: { ...base.message, ...fields } };
}

/** The Telegram getMe requests the listener has sent since the mocks were cleared. */
function getMeCalls(): number {
  return vi.mocked(httpsRequest).mock.calls.filter(([options]) => String((options as { path?: unknown }).path).endsWith("/getMe")).length;
}

function mentionRoute(chat: string, pane: string): ReplyListenerDaemonConfig {
  return {
    ...daemonConfig(),
    routes: parseReplyRoutes([{ platform: "telegram", chat, target: { pane }, allowFrom: ["42"], activation: "mention" }]),
  };
}

describe("mentions and replies on Telegram", () => {
  it("injects a message that names the bot by @username, with no mentionPatterns", async () => {
    const config = mentionRoute("129", "%13");
    telegram.updates.push(
      withFields(update(10, 515, "@omc_bot status", 42, 129), { entities: [{ type: "mention", offset: 0, length: 8 }] }),
    );
    const state = daemonState();

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%13", expect.stringContaining("@omc_bot status"), true);
  });

  it("does not count a reply to another bot's message as a mention", async () => {
    const config = mentionRoute("130", "%14");
    telegram.updates.push(
      withFields(update(11, 516, "run tests", 42, 130), {
        reply_to_message: { message_id: 1, from: OTHER_BOT_ACCOUNT, text: "other bot text" },
      }),
    );
    const state = daemonState();

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("counts a reply to a message of this bot as a mention", async () => {
    const config = mentionRoute("131", "%15");
    telegram.updates.push(
      withFields(update(12, 517, "run tests", 42, 131), {
        reply_to_message: { message_id: 2, from: BOT_ACCOUNT, text: "bot text" },
      }),
    );
    const state = daemonState();

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%15", expect.stringContaining("run tests"), true);
  });
});

describe("bot identity failures", () => {
  const registerSession = (platform: "telegram" | "discord-bot", messageId: string, pane: string) =>
    registerMessage({
      platform,
      messageId,
      sessionId: `sess-identity-${messageId}`,
      tmuxPaneId: pane,
      tmuxSessionName: "omc",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
  // The outage line is written once per outage; the log file is shared by the cases, so the count is taken as a difference.
  const outageLines = (): number => {
    try {
      return (readFileSync(join(sandbox.root, "reply-listener.log"), "utf-8").match(/telegram identity unavailable/g) ?? []).length;
    } catch {
      return 0;
    }
  };

  // The wait before a retry is read from Date.now, so the tests move the clock by hand.
  let clock = 0;
  let restoreNow: (() => void) | undefined;
  beforeEach(() => {
    clock = Date.now();
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    restoreNow = () => spy.mockRestore();
  });

  afterEach(() => {
    restoreNow?.();
    vi.unstubAllGlobals();
  });

  it("keeps replies to sessions flowing while getMe fails, logs the skip once, and routes once getMe succeeds", async () => {
    telegram.meFails = true;
    const config: ReplyListenerDaemonConfig = {
      ...daemonConfig(),
      routes: parseReplyRoutes([{ platform: "telegram", chat: "-1", target: { pane: "%70" }, allowFrom: ["42"], activation: "always" }]),
    };
    registerSession("telegram", "5200", "%71");
    const state = daemonState();
    const before = outageLines();

    telegram.updates.push(
      withFields(update(20, 530, "answer", 42, -1), { reply_to_message: { message_id: 5200, from: BOT_ACCOUNT, text: "question" } }),
      update(21, 531, "run tests", 42, -1),
    );
    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledWith("%71", expect.stringContaining("answer"), expect.anything());
    expect(sendToPane).not.toHaveBeenCalledWith("%70", expect.anything(), expect.anything());
    expect(state.telegramLastUpdateId).toBe(21);
    expect(outageLines() - before).toBe(1);

    clock += 30_000;
    telegram.meFails = false;
    telegram.updates.push(update(22, 532, "run tests", 42, -1));
    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledWith("%70", expect.stringContaining("run tests"), expect.anything());
    expect(outageLines() - before).toBe(1);
  });

  it("reads getMe again only after the wait, and keeps replies to sessions flowing until then", async () => {
    telegram.meFails = true;
    const config: ReplyListenerDaemonConfig = {
      ...daemonConfig(),
      routes: parseReplyRoutes([{ platform: "telegram", chat: "-1", target: { pane: "%80" }, allowFrom: ["42"], activation: "always" }]),
    };
    registerSession("telegram", "5300", "%81");
    registerSession("telegram", "5301", "%82");
    const state = daemonState();

    telegram.updates.push(
      withFields(update(40, 540, "first answer", 42, -1), { reply_to_message: { message_id: 5300, from: BOT_ACCOUNT, text: "question" } }),
    );
    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    expect(getMeCalls()).toBe(1);

    // Within the 30 s wait getMe is not read again, and the reply to a session still arrives.
    clock += 10_000;
    telegram.updates.push(
      withFields(update(41, 541, "second answer", 42, -1), { reply_to_message: { message_id: 5301, from: BOT_ACCOUNT, text: "question" } }),
    );
    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    expect(getMeCalls()).toBe(1);
    expect(sendToPane).toHaveBeenCalledWith("%82", expect.stringContaining("second answer"), expect.anything());

    // After the wait getMe is read again; it succeeds, and the route gets its message.
    clock += 20_000;
    telegram.meFails = false;
    telegram.updates.push(update(42, 542, "run tests", 42, -1));
    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    expect(getMeCalls()).toBe(2);
    expect(sendToPane).toHaveBeenCalledWith("%80", expect.stringContaining("run tests"), expect.anything());
  });

  it("keeps replies to sessions flowing on Discord while users/@me fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "https://discord.com/api/v10/users/@me") return new Response("", { status: 500 });
        if (url.startsWith("https://discord.com/api/v10/channels/806/messages")) {
          return jsonResponse([
            discordMessage("806", snowflakeAt(Date.now()), "discord reply to session", { id: "9100", authorId: DISCORD_BOT }),
          ]);
        }
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    registerSession("discord-bot", "9100", "%91");
    const config = discordConfig("806", "%92", "always");
    const state = daemonState();

    await pollDiscord(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledWith("%91", expect.stringContaining("discord reply to session"), expect.anything());
    expect(sendToPane).not.toHaveBeenCalledWith("%92", expect.anything(), expect.anything());
  });
});

describe("reply priority over routes", () => {
  it("does not send a reply to a registered notification to the route that covers its chat", async () => {
    registerMessage({
      platform: "telegram",
      messageId: "5150",
      sessionId: "sess-priority",
      tmuxPaneId: "%40",
      tmuxSessionName: "omc",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
    const config: ReplyListenerDaemonConfig = {
      ...daemonConfig(),
      routes: parseReplyRoutes([{ platform: "telegram", chat: "-1", target: { pane: "%41" }, allowFrom: ["42"], activation: "always" }]),
    };
    telegram.updates.push(
      withFields(update(13, 518, "answer", 42, -1), { reply_to_message: { message_id: 5150, from: BOT_ACCOUNT, text: "question" } }),
    );
    const state = daemonState();

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledWith("%40", expect.stringContaining("answer"), expect.anything());
    expect(sendToPane).not.toHaveBeenCalledWith("%41", expect.anything(), expect.anything());
  });

  it("injects a reply to a registered notification into its own pane when a route also covers the message", async () => {
    registerMessage({
      platform: "telegram",
      messageId: "5151",
      sessionId: "sess-priority-positive",
      tmuxPaneId: "%42",
      tmuxSessionName: "omc",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
    const config: ReplyListenerDaemonConfig = {
      ...daemonConfig(),
      routes: parseReplyRoutes([{ platform: "telegram", chat: "-1", target: { pane: "%43" }, allowFrom: ["42"], activation: "always" }]),
    };
    telegram.updates.push(
      withFields(update(14, 519, "answer", 42, -1), { reply_to_message: { message_id: 5151, from: BOT_ACCOUNT, text: "question" } }),
    );
    const state = daemonState();

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledWith("%42", expect.stringContaining("answer"), expect.anything());
    expect(sendToPane).not.toHaveBeenCalledWith("%43", expect.anything(), expect.anything());
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

const DISCORD_BOT = "900000000000000001";
const DISCORD_OTHER_BOT = "600000000000000001";
const DISCORD_USER = "700000000000000001";

/** A Discord snowflake whose timestamp is ms (epoch milliseconds). */
function snowflakeAt(ms: number): string {
  return String((BigInt(ms) - BigInt(1420070400000)) << BigInt(22));
}

function discordMessage(channel: string, id: string, content: string, replyTo?: { id: string; authorId: string }) {
  return {
    id,
    channel_id: channel,
    content,
    author: { id: DISCORD_USER, username: "user7", bot: false },
    ...(replyTo && {
      message_reference: { message_id: replyTo.id },
      referenced_message: { id: replyTo.id, author: { id: replyTo.authorId, bot: true } },
    }),
  };
}

/** Fake Discord API: /users/@me returns the bot account, the channel's messages endpoint returns the given messages. */
function stubDiscord(channel: string, messages: unknown[]): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "https://discord.com/api/v10/users/@me") {
        return jsonResponse({ id: DISCORD_BOT, username: "omc", bot: true });
      }
      if (url.startsWith(`https://discord.com/api/v10/channels/${channel}/messages`)) return jsonResponse(messages);
      throw new Error(`unexpected request: ${url}`);
    }),
  );
}

function discordConfig(channel: string, pane: string, activation: "mention" | "always"): ReplyListenerDaemonConfig {
  return {
    ...daemonConfig(),
    discordBotToken: "discord-token",
    discordChannelId: channel,
    authorizedDiscordUserIds: [DISCORD_USER],
    routes: parseReplyRoutes([{ platform: "discord-bot", chat: channel, target: { pane }, allowFrom: [DISCORD_USER], activation }]),
  };
}

describe("chat routes on Discord", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not inject a reply to a message of another bot account", async () => {
    stubDiscord("801", [discordMessage("801", snowflakeAt(Date.now()), "other bot text", { id: "5", authorId: DISCORD_OTHER_BOT })]);
    const config = discordConfig("801", "%50", "mention");
    const state = daemonState();

    await pollDiscord(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("injects a reply to a message of this bot account", async () => {
    stubDiscord("802", [discordMessage("802", snowflakeAt(Date.now()), "discord reply text", { id: "6", authorId: DISCORD_BOT })]);
    const config = discordConfig("802", "%51", "mention");
    const state = daemonState();

    await pollDiscord(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%51", expect.stringContaining("discord reply text"), true);
  });

  it("injects a message that mentions the bot account, with no mentionPatterns", async () => {
    stubDiscord("804", [
      { ...discordMessage("804", snowflakeAt(Date.now()), `<@${DISCORD_BOT}> run tests`), mentions: [{ id: DISCORD_BOT, username: "omc", bot: true }] },
    ]);
    const config = discordConfig("804", "%53", "mention");
    const state = daemonState();

    await pollDiscord(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith("%53", expect.stringContaining("run tests"), true);
  });

  it("does not count a mention of another account as a mention", async () => {
    stubDiscord("805", [
      { ...discordMessage("805", snowflakeAt(Date.now()), `<@${DISCORD_OTHER_BOT}> run tests`), mentions: [{ id: DISCORD_OTHER_BOT, username: "other", bot: true }] },
    ]);
    const config = discordConfig("805", "%54", "mention");
    const state = daemonState();

    await pollDiscord(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("does not route a message sent before the daemon started, and advances the cursor past it", async () => {
    const oldId = snowflakeAt(Date.now() - 60_000);
    stubDiscord("803", [discordMessage("803", oldId, "old text", { id: "7", authorId: DISCORD_BOT })]);
    const config = discordConfig("803", "%52", "always");
    const state = { ...daemonState(), startedAt: new Date().toISOString() };

    await pollDiscord(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
    expect(state.discordLastMessageId).toBe(oldId);
  });
});

describe("chat routes on Slack", () => {
  const slackConfig = (chat: string, pane: string): ReplyListenerDaemonConfig => ({
    ...daemonConfig(),
    routes: parseReplyRoutes([
      { platform: "slack-bot", chat, target: { pane }, allowFrom: ["U1"], activation: "mention", mentionPatterns: ["^omc\\b"] },
    ]),
  });
  const slackMessage = (chat: string, messageId: string, text: string, sentAt: number): InboundMessage => ({
    platform: "slack-bot",
    chat,
    senderId: "U1",
    sender: "alice",
    messageId,
    text,
    sentAt,
  });

  it("injects a message that matches a mentionPatterns entry", async () => {
    const config = slackConfig("C901", "%60");
    const state = daemonState();

    routeInbound(slackMessage("C901", "1.1", "omc run tests", Date.now()), config, null);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).toHaveBeenCalledWith("%60", expect.stringContaining("omc run tests"), true);
  });

  it("keeps a message that matches no pattern as context, without injecting it", async () => {
    const config = slackConfig("C902", "%61");
    const state = daemonState();

    routeInbound(slackMessage("C902", "1.2", "just chatting", Date.now()), config, null);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("does not route a message sent before the daemon started", async () => {
    const config = slackConfig("C903", "%62");
    const state = daemonState();
    const cutoff = Date.now();

    expect(routeInbound(slackMessage("C903", "1.3", "omc run tests", cutoff - 1000), config, cutoff)).toBe(true);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendToPane).not.toHaveBeenCalled();
  });
});

describe("chat routes of an adapter message whose session has no pane", () => {
  it("is dropped, not delivered, and accepted by no route", async () => {
    const config: ReplyListenerDaemonConfig = {
      ...daemonConfig(),
      routes: parseReplyRoutes([
        { platform: "slack-bot", chat: "C904", target: { session: "s-route-no-pane" }, allowFrom: ["U1"], activation: "always" },
      ]),
    };
    const message: InboundMessage = {
      platform: "slack-bot",
      chat: "C904",
      senderId: "U1",
      sender: "alice",
      messageId: "1.4",
      text: "omc run tests",
      sentAt: Date.now(),
    };

    // The sender must pass the adapter's allow list, or the message is rejected before any route is reached.
    const previousAllowed = process.env.OMC_SLACK_BOT_ALLOWED_USERS;
    process.env.OMC_SLACK_BOT_ALLOWED_USERS = "U1";
    try {
      vi.mocked(sendToPane).mockClear();
      const outcome = await handleAdapterMessage(message, config, daemonState(), rateLimiter);

      expect(outcome).toEqual({ outcome: "handled", disposition: { accepted: false }, held: false });
      // The route's no-pane warning tells this case apart from a sender rejection, which also ends as dropped.
      expect(readFileSync(join(sandbox.root, "reply-listener.log"), "utf-8")).toContain("the session of its route has no pane (s-route-no-pane)");
      await deliverRoutedMessages(config, daemonState(), rateLimiter);
      expect(sendToPane).not.toHaveBeenCalled();
    } finally {
      if (previousAllowed === undefined) delete process.env.OMC_SLACK_BOT_ALLOWED_USERS;
      else process.env.OMC_SLACK_BOT_ALLOWED_USERS = previousAllowed;
    }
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

vi.mock("../platforms/pairing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platforms/pairing.js")>()),
  requestPairing: vi.fn(async () => undefined),
}));

// Durable chat rows (the webhook path): a row is settled only once its text is typed into the pane, and a refused text
// is retried by the queue. The queue file is shared by the file's cases, so counts are read as differences.
describe("durable chat rows in the reply listener", () => {
  const ALLOWED = `${platformSwitchName("slack-bot")}_ALLOWED_USERS`;
  const slackRoutes = (chat: string, pane: string, activation: "always" | "mention" = "always") =>
    parseReplyRoutes([{ platform: "slack-bot", chat, target: { pane }, allowFrom: ["U1"], activation, mentionPatterns: ["^omc\\b"] }]);
  const configFor = (routes: ReplyRoute[]): ReplyListenerDaemonConfig => ({ ...daemonConfig(), routes });
  const counts = () => {
    const queue = openIngressQueue(ingressQueuePath());
    try {
      return queue.countByState();
    } finally {
      queue.close();
    }
  };
  const injectionsTo = (pane: string) => vi.mocked(sendToPane).mock.calls.filter(([target]) => target === pane);
  const sendsTo = (pane: string) => vi.mocked(sendToPaneOutcome).mock.calls.filter(([target]) => target === pane);
  const enqueueSlack = (messageId: string, text: string, chat: string, senderId = "U1") => {
    const queue = openIngressQueue(ingressQueuePath());
    try {
      const message: InboundMessage = { platform: "slack-bot", chat, senderId, sender: senderId, messageId, text };
      queue.enqueue("slack-bot", { kind: ADAPTER_INBOUND_KIND, message }, Date.now());
    } finally {
      queue.close();
    }
  };

  beforeEach(() => {
    process.env[ALLOWED] = "U1";
    vi.mocked(sendToPane).mockClear();
  });

  afterEach(() => {
    delete process.env[ALLOWED];
  });

  it("holds a row until its text is typed in, then settles it, and types the text once", async () => {
    const config = configFor(slackRoutes("D1", "%80"));
    const state = daemonState();
    const before = counts();
    enqueueSlack("d-1", "run the suite", "D1");

    await drainIngressQueue(config, state, rateLimiter);
    expect(counts()).toEqual({ ...before, pending: before.pending + 1 });
    expect(injectionsTo("%80")).toHaveLength(0);

    await deliverRoutedMessages(config, state, rateLimiter);
    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%80")).toHaveLength(1);
    expect(injectionsTo("%80")[0][1]).toContain("run the suite");
    expect(counts()).toEqual({ ...before, done: before.done + 1 });
  });

  it("types three messages of one debounce batch together and settles all three rows", async () => {
    const config = configFor(slackRoutes("D2", "%81"));
    const state = daemonState();
    const before = counts();
    enqueueSlack("d-2a", "alpha", "D2");
    enqueueSlack("d-2b", "beta", "D2");
    enqueueSlack("d-2c", "gamma", "D2");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%81")).toHaveLength(1);
    expect(injectionsTo("%81")[0][1]).toContain("alpha / beta / gamma");
    expect(counts()).toEqual({ ...before, done: before.done + 3 });
  });

  it("ends a row whose text was typed with an unconfirmed Enter as dead, and does not type it again", async () => {
    const config = configFor(slackRoutes("D5", "%87"));
    const state = daemonState();
    const before = counts();
    vi.mocked(sendToPaneOutcome).mockImplementationOnce(() => "unconfirmed");
    enqueueSlack("d-5", "rm the branch", "D5");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendsTo("%87")).toHaveLength(1);
    expect(counts()).toEqual({ ...before, dead: before.dead + 1 });
  });

  it("types three messages with an unconfirmed Enter once, and ends all three rows as dead", async () => {
    const config = configFor(slackRoutes("D6", "%88"));
    const state = daemonState();
    const before = counts();
    vi.mocked(sendToPaneOutcome).mockImplementationOnce(() => "unconfirmed");
    enqueueSlack("d-6a", "alpha", "D6");
    enqueueSlack("d-6b", "beta", "D6");
    enqueueSlack("d-6c", "gamma", "D6");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sendsTo("%88")).toHaveLength(1);
    expect(counts()).toEqual({ ...before, dead: before.dead + 3 });
  });

  it("leaves a refused text pending, and the queue retries it once", async () => {
    const config = configFor(slackRoutes("D3", "%82"));
    const state = daemonState();
    const before = counts();
    vi.mocked(sendToPane).mockReturnValueOnce(false);
    enqueueSlack("d-3", "retry me", "D3");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    expect(injectionsTo("%82")).toHaveLength(1);
    expect(counts()).toEqual({ ...before, pending: before.pending + 1 });

    // The retry waits the queue's first backoff, one second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%82")).toHaveLength(2);
    expect(injectionsTo("%82")[1][1]).toContain("retry me");
    expect(counts()).toEqual({ ...before, done: before.done + 1 });
  });

  it("settles a message from a sender outside allowFrom at once, and types nothing", async () => {
    const config = configFor(slackRoutes("D4", "%83"));
    const state = daemonState();
    const before = counts();
    enqueueSlack("d-4", "let me in", "D4", "U9");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%83")).toHaveLength(0);
    expect(counts()).toEqual({ ...before, done: before.done + 1 });
  });

  it("settles a command at once, types nothing for it, and applies the mode it names", async () => {
    const config = configFor(slackRoutes("D5", "%84", "mention"));
    const state = daemonState();
    const before = counts();
    // Message ids are unique across this file (see the context test below).
    enqueueSlack("d-5b", "/activation always", "D5");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%84")).toHaveLength(0);
    expect(counts()).toEqual({ ...before, done: before.done + 1 });

    // The mode is now "always": a text without a mention is injected alone. In "mention" it would wait as context.
    enqueueSlack("d-5c", "after the command", "D5");
    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%84")).toHaveLength(1);
    expect(injectionsTo("%84")[0][1]).toContain("after the command");
    expect(counts()).toEqual({ ...before, done: before.done + 2 });
  });

  it("keeps a context message held until a mention types it, and settles both rows then", async () => {
    const config = configFor(slackRoutes("D6", "%85", "mention"));
    const state = daemonState();
    const before = counts();
    // Message ids are unique across this file: the adapter deduper keeps an id for 20 minutes and is not reset between tests.
    enqueueSlack("d-6d", "context a", "D6");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    expect(injectionsTo("%85")).toHaveLength(0);
    expect(counts()).toEqual({ ...before, pending: before.pending + 1 });

    enqueueSlack("d-6e", "omc status", "D6");
    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%85")).toHaveLength(1);
    expect(injectionsTo("%85")[0][1]).toContain("context a");
    expect(injectionsTo("%85")[0][1]).toContain("omc status");
    expect(counts()).toEqual({ ...before, done: before.done + 2 });
  });

  it("types a message the platform repeats only once, and settles the repeat as a duplicate", async () => {
    const config = configFor(slackRoutes("D7", "%86"));
    const state = daemonState();
    const before = counts();
    enqueueSlack("d-7", "once", "D7");
    enqueueSlack("d-7", "once", "D7");

    await drainIngressQueue(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(injectionsTo("%86")).toHaveLength(1);
    expect(counts()).toEqual({ ...before, done: before.done + 2 });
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

describe("routed messages without a queue row that the rate limit or a failed injection holds", () => {
  // Chats 7201 to 7205 and message ids 7701 to 7714 belong to these cases only, so no other case's batch reaches their panes.
  const routeConfig = (chat: string, pane: string): ReplyListenerDaemonConfig => ({
    ...daemonConfig(),
    routes: parseReplyRoutes([{ platform: "telegram", chat, target: { pane }, allowFrom: ["42"], activation: "always" }]),
  });
  /** A mention route with two senders: 43 gives context, 42 mentions the bot. */
  const twoSenderConfig = (chat: string, pane: string): ReplyListenerDaemonConfig => ({
    ...daemonConfig(),
    authorizedTelegramUserIds: ["42", "43"],
    routes: parseReplyRoutes([{ platform: "telegram", chat, target: { pane }, allowFrom: ["42", "43"], activation: "mention" }]),
  });
  /** A message that names the bot by its @username. */
  const mentionOf = (updateId: number, messageId: number, text: string, fromId: number, chat: string) =>
    withFields(update(updateId, messageId, text, fromId, Number(chat)), { entities: [{ type: "mention", offset: 0, length: 8 }] });
  /** A rate limiter that refuses the first injection and admits the ones after it; a refused injection waits one minute. */
  const refusesFirst = () =>
    ({
      canProceed: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
      nextFreeAt: () => Date.now() + 60_000,
    }) as unknown as Parameters<typeof pollTelegram>[2];
  /** The texts typed into one pane, in order. */
  const sentTo = (pane: string): string[] =>
    vi.mocked(sendToPane).mock.calls.filter(([target]) => target === pane).map(([, text]) => String(text));
  /** The Telegram replies to one chat that say the message was not delivered. */
  const refusalsTo = (chat: string): string[] =>
    telegram.sent.filter((body) => body.includes(`"chat_id":"${chat}"`) && body.includes("not delivered"));

  let now = 1_000_000;
  let clock: { mockRestore(): void };
  beforeEach(() => {
    now = 1_000_000;
    telegram.sent.length = 0;
    clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    clock.mockRestore();
  });

  it("delivers a message that the rate limit held once its wait has passed, and types it once", async () => {
    const config = routeConfig("7201", "%7201");
    const state = daemonState();
    const limiter = refusesFirst();
    telegram.updates.push(update(7701, 7701, "run the suite", 42, 7201));

    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7201")).toEqual([]);

    // The message waits one minute, the length of the rate limit window.
    now += 60_000;
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7201")).toEqual(["[reply:telegram] run the suite"]);

    now += 600_000;
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7201")).toEqual(["[reply:telegram] run the suite"]);
    expect(refusalsTo("7201")).toEqual([]);
  });

  it("holds a later message of the conversation behind the one the rate limit held, so they keep their order", async () => {
    const config = routeConfig("7202", "%7202");
    const state = daemonState();
    const limiter = refusesFirst();
    telegram.updates.push(update(7702, 7702, "first", 42, 7202));

    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);

    telegram.updates.push(update(7703, 7703, "second", 42, 7202));
    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7202")).toEqual([]);

    now += 60_000;
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7202")).toEqual(["[reply:telegram] first"]);

    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7202")).toEqual(["[reply:telegram] first", "[reply:telegram] second"]);
  });

  it("retries a message whose injection failed, then tells its sender once that it was not delivered", async () => {
    const config = routeConfig("7203", "%7203");
    const state = daemonState();
    // The pane refuses the text on three attempts, the last of which is the final one.
    vi.mocked(sendToPane).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false);
    telegram.updates.push(update(7704, 7704, "deploy", 42, 7203));

    await pollTelegram(config, state, rateLimiter);
    await deliverRoutedMessages(config, state, rateLimiter);
    now += 60_000;
    await deliverRoutedMessages(config, state, rateLimiter);
    expect(refusalsTo("7203")).toEqual([]);
    now += 60_000;
    await deliverRoutedMessages(config, state, rateLimiter);

    expect(sentTo("%7203")).toEqual(["[reply:telegram] deploy", "[reply:telegram] deploy", "[reply:telegram] deploy"]);
    expect(refusalsTo("7203")).toHaveLength(1);

    now += 3_600_000;
    await deliverRoutedMessages(config, state, rateLimiter);
    expect(sentTo("%7203")).toHaveLength(3);
    expect(refusalsTo("7203")).toHaveLength(1);
  });

  it("holds a mention the rate limit refused with the context of another sender; a later mention of its sender waits, the other sender goes on", async () => {
    const config = twoSenderConfig("7204", "%7204");
    const state = daemonState();
    const limiter = refusesFirst();

    telegram.updates.push(update(7705, 7705, "context a", 43, 7204));
    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7204")).toEqual([]);

    telegram.updates.push(mentionOf(7706, 7706, "@omc_bot run the suite", 42, "7204"));
    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7204")).toEqual([]);

    telegram.updates.push(mentionOf(7707, 7707, "@omc_bot second", 42, "7204"), mentionOf(7708, 7708, "@omc_bot status", 43, "7204"));
    await pollTelegram(config, state, limiter);
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7204")).toEqual([expect.stringContaining("status")]);

    // The held mention goes once its wait has passed: its context comes before it, once, and no later message joins it.
    now += 60_000;
    await deliverRoutedMessages(config, state, limiter);
    const typed = sentTo("%7204");
    expect(typed).toHaveLength(2);
    expect(typed[1]).toContain("context a");
    expect(typed[1]).toContain("run the suite");
    expect(typed[1]).not.toContain("second");
    expect(typed[1].indexOf("context a")).toBeLessThan(typed[1].indexOf("run the suite"));

    // The later mention of the same sender goes after it, and the context is typed only once in all.
    await deliverRoutedMessages(config, state, limiter);
    expect(sentTo("%7204")).toHaveLength(3);
    expect(sentTo("%7204")[2]).toContain("second");
    expect(sentTo("%7204").filter((text) => text.includes("context a"))).toHaveLength(1);
  });

  it("holds a mention whose injection failed with the context of another sender, and refuses it to its sender after the third attempt", async () => {
    const config = twoSenderConfig("7205", "%7205");
    const state = daemonState();
    // The pane refuses the text of the mention; the text of the other sender goes through.
    vi.mocked(sendToPane).mockImplementation((_pane: string, text: string) => !String(text).includes("run the suite"));
    try {
      /** The attempts to type the mention, in order. */
      const attempts = (): string[] => sentTo("%7205").filter((text) => text.includes("run the suite"));

      telegram.updates.push(update(7709, 7709, "context b", 43, 7205));
      await pollTelegram(config, state, rateLimiter);
      await deliverRoutedMessages(config, state, rateLimiter);

      telegram.updates.push(mentionOf(7710, 7710, "@omc_bot run the suite", 42, "7205"));
      await pollTelegram(config, state, rateLimiter);
      await deliverRoutedMessages(config, state, rateLimiter);
      expect(attempts()).toHaveLength(1);

      telegram.updates.push(mentionOf(7711, 7711, "@omc_bot second", 42, "7205"), mentionOf(7712, 7712, "@omc_bot status", 43, "7205"));
      await pollTelegram(config, state, rateLimiter);
      await deliverRoutedMessages(config, state, rateLimiter);
      expect(sentTo("%7205").filter((text) => text.includes("second"))).toEqual([]);
      expect(sentTo("%7205").filter((text) => text.includes("status"))).toHaveLength(1);

      now += 60_000;
      await deliverRoutedMessages(config, state, rateLimiter);
      expect(attempts()).toHaveLength(2);
      expect(refusalsTo("7205")).toEqual([]);

      // The third attempt is the last: its failure refuses the mention, once, as a reply to that mention.
      now += 60_000;
      await deliverRoutedMessages(config, state, rateLimiter);
      expect(attempts()).toHaveLength(3);
      expect(refusalsTo("7205")).toHaveLength(1);
      expect(refusalsTo("7205")[0]).toContain('"reply_to_message_id":7710');

      // Every attempt types the same text, with the context once.
      expect(attempts().every((text) => text.split("context b").length === 2)).toBe(true);

      // The later mention of the refused sender goes after the refusal.
      await deliverRoutedMessages(config, state, rateLimiter);
      expect(sentTo("%7205").filter((text) => text.includes("second"))).toHaveLength(1);
    } finally {
      vi.mocked(sendToPane).mockImplementation(() => true);
    }
  });
});
