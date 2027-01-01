/**
 * Tests for the pane input lock around reply injection in src/notifications/reply-listener.ts.
 *
 * With OMC_CHANNEL_MEDIA=1 a tmux pane is read, checked and typed into under withPaneInputLock. The lock, tmux and the
 * pane detector are mocked; the sanitization and the chat route queue run for real. /stop only sends Escape and takes no lock.
 */

import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from "vitest";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { PANE_INPUT_BUSY } from "../../team/pane-input-lock.js";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";
import { parseReplyRoutes, type InboundMessage } from "../inbound-router.js";
import type { ReplyRoute } from "../types.js";
import {
  deliverRoutedMessages,
  injectReplyResult,
  RateLimiter,
  routeInbound,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

const mocks = vi.hoisted(() => ({
  tmuxExec: vi.fn((_args: string[], _options?: unknown) => ""),
  withPaneInputLock: vi.fn(),
  capturePaneContent: vi.fn((_paneId: string, _lines?: number) => ""),
  sendToPane: vi.fn((_paneId: string, _text: string, _enter?: boolean) => true),
}));

// The state root is a fresh temporary directory per test file; the log of the listener is read from there.
vi.mock("../../utils/paths.js", async (importOriginal) => {
  const { mkdtempSync, realpathSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "omc-pane-lock-"));
  return {
    ...(await importOriginal<typeof import("../../utils/paths.js")>()),
    getGlobalOmcStateRoot: () => root,
  };
});

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: mocks.tmuxExec,
}));

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
  capturePaneContent: mocks.capturePaneContent,
  sendToPane: mocks.sendToPane,
  // Chat routes send through the outcome primitive, which reports through sendToPane: the sends stay counted there.
  sendToPaneOutcome: (paneId: string, text: string, enter?: boolean) =>
    mocks.sendToPane(paneId, text, enter) ? "delivered" : "not_attempted",
}));

vi.mock("../../team/pane-input-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../team/pane-input-lock.js")>()),
  withPaneInputLock: mocks.withPaneInputLock,
}));

const PANE = "%3";
const SOCKET = "/tmp/omc-pane-lock-test/tmux.sock";
const PROMPT_BOX = "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n";
const PATH_A = "[attachment: /p/.omc/inbox/1.7/a.png]";
const CHAT_NAME = "C-pane-lock";

const originalEnv = process.env;

const config = {
  includePrefix: false,
  maxMessageLength: 500,
} as unknown as Parameters<typeof injectReplyResult>[3];

/** The lines the listener wrote to its log in this test. */
function logLines(): string[] {
  const path = join(getGlobalOmcStateRoot(), "reply-listener.log");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
}

/** Makes tmux report `socket` as the socket path of a pane; every other tmux call returns nothing. */
function socketReturns(socket: string): void {
  mocks.tmuxExec.mockImplementation((args: string[]) =>
    args[0] === "display-message" && args.includes("#{socket_path}") ? socket : "",
  );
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

function daemonConfig(routes: ReplyRoute[]): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    pollIntervalMs: 3000,
    maxMessageLength: 500,
    rateLimitPerMinute: 10,
    includePrefix: false,
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: [],
    telegramBotToken: "",
    telegramChatId: "",
    authorizedTelegramUserIds: [],
    routes,
  };
}

/** A Slack route into the test pane: the sender U1 is allowed, and the route cuts its text to `extra.maxInjectChars`. */
function paneRoute(chat: string, extra: Record<string, unknown>): ReplyRoute[] {
  return parseReplyRoutes([{ platform: "slack-bot", chat, target: { pane: PANE }, allowFrom: ["U1"], ...extra }]);
}

function slackMessage(chat: string, messageId: string, text: string, attachments?: string[]): InboundMessage {
  return {
    platform: "slack-bot",
    chat,
    senderId: "U1",
    sender: "alice",
    messageId,
    text,
    ...(attachments === undefined ? {} : { attachments }),
  };
}

afterAll(() => {
  rmSync(getGlobalOmcStateRoot(), { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv, OMC_CHANNEL_MEDIA: "1", OMC_REPLY_ROUTES: "1", OMC_REPLY_DEBOUNCE_MS: "0" };
  delete process.env.OMC_REPLY_STOP;
  rmSync(join(getGlobalOmcStateRoot(), "reply-listener.log"), { force: true });
  mocks.tmuxExec.mockImplementation(() => "");
  mocks.capturePaneContent.mockReturnValue(PROMPT_BOX);
  mocks.sendToPane.mockReturnValue(true);
  mocks.withPaneInputLock.mockImplementation(async (_socket: string, _pane: string, _waitMs: number, fn: () => Promise<unknown>) =>
    fn(),
  );
});

afterEach(() => {
  process.env = originalEnv;
  vi.useRealTimers();
});

describe("reply injection under the pane input lock", () => {
  it("types the reply only after the lock is released, and asks the lock to wait 15 s", async () => {
    socketReturns(SOCKET);
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = () => resolve();
    });
    mocks.withPaneInputLock.mockImplementation(async (_socket: string, _pane: string, _waitMs: number, fn: () => Promise<unknown>) => {
      await gate;
      return fn();
    });

    const pending = injectReplyResult(PANE, "hello", "telegram", config);
    await vi.waitFor(() => expect(mocks.withPaneInputLock).toHaveBeenCalledTimes(1));
    expect(mocks.sendToPane).not.toHaveBeenCalled();

    open();
    await expect(pending).resolves.toBe("delivered");
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
    expect(mocks.withPaneInputLock).toHaveBeenCalledWith(SOCKET, PANE, 15_000, expect.any(Function));
  });

  it("types once without the lock, with one WARN line, when the lock stays busy", async () => {
    socketReturns(SOCKET);
    mocks.withPaneInputLock.mockResolvedValue(PANE_INPUT_BUSY);

    await expect(injectReplyResult(PANE, "hello", "telegram", config)).resolves.toBe("delivered");

    expect(mocks.withPaneInputLock).toHaveBeenCalledWith(SOCKET, PANE, 15_000, expect.any(Function));
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
    expect(mocks.sendToPane).toHaveBeenCalledWith(PANE, "hello", true);
    expect(
      logLines().filter((line) => line.includes(`WARN: Pane ${PANE} input lock is still busy, typing without it.`)),
    ).toHaveLength(1);
  });

  it("types without the lock when tmux gives no socket path", async () => {
    socketReturns("");

    await expect(injectReplyResult(PANE, "hello", "telegram", config)).resolves.toBe("delivered");

    expect(mocks.withPaneInputLock).not.toHaveBeenCalled();
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
  });

  it("types without the lock when reading the socket path fails", async () => {
    mocks.tmuxExec.mockImplementation((args: string[]) => {
      if (args[0] === "display-message") throw new Error("no server running");
      return "";
    });

    await expect(injectReplyResult(PANE, "hello", "telegram", config)).resolves.toBe("delivered");

    expect(mocks.withPaneInputLock).not.toHaveBeenCalled();
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
  });

  it("sends /stop as one Escape without the lock", async () => {
    process.env.OMC_REPLY_STOP = "1";
    socketReturns(SOCKET);

    await expect(injectReplyResult(PANE, "/stop", "telegram", config)).resolves.toBe("delivered");

    expect(mocks.withPaneInputLock).not.toHaveBeenCalled();
    expect(mocks.tmuxExec).toHaveBeenCalledTimes(1);
    expect(mocks.tmuxExec).toHaveBeenCalledWith(["send-keys", "-t", PANE, "Escape"], { stripTmux: true, timeout: 2000 });
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });

  it("uses neither the lock nor a socket lookup while OMC_CHANNEL_MEDIA is off", async () => {
    delete process.env.OMC_CHANNEL_MEDIA;
    socketReturns(SOCKET);

    await expect(injectReplyResult(PANE, "hello", "telegram", config)).resolves.toBe("delivered");

    expect(mocks.tmuxExec).not.toHaveBeenCalled();
    expect(mocks.withPaneInputLock).not.toHaveBeenCalled();
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
  });
});

describe("file paths of a routed message reach the pane", () => {
  it("keeps the path of a file whole when the route cuts the text to 20 characters", async () => {
    const config20 = daemonConfig(paneRoute(`${CHAT_NAME}-20`, { activation: "always", maxInjectChars: 20 }));

    routeInbound(slackMessage(`${CHAT_NAME}-20`, "1.20", "x".repeat(30), [PATH_A]), config20, null);
    await deliverRoutedMessages(config20, daemonState(), new RateLimiter(100));

    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
    const sent = String(mocks.sendToPane.mock.calls[0][1]);
    expect(sent.startsWith("x".repeat(20))).toBe(true);
    expect(sent).not.toContain("x".repeat(21));
    expect(sent).toContain(PATH_A);
  });

  it("keeps the path when the first typing fails and the retry types the text again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T10:00:00Z"));
    const config20 = daemonConfig(paneRoute(`${CHAT_NAME}-retry`, { activation: "always", maxInjectChars: 20 }));
    mocks.sendToPane.mockReturnValueOnce(false);

    routeInbound(slackMessage(`${CHAT_NAME}-retry`, "1.30", "x".repeat(30), [PATH_A]), config20, null);
    await deliverRoutedMessages(config20, daemonState(), new RateLimiter(100));
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);

    // The retry of a message without a queue row is due one minute after the failed attempt.
    vi.setSystemTime(new Date("2027-01-01T10:01:00Z"));
    await deliverRoutedMessages(config20, daemonState(), new RateLimiter(100));

    expect(mocks.sendToPane).toHaveBeenCalledTimes(2);
    expect(String(mocks.sendToPane.mock.calls[1][1])).toContain(PATH_A);
  });

  it("sends the path of a file kept as context with the next mention", async () => {
    const chat = `${CHAT_NAME}-context`;
    const config = daemonConfig(
      paneRoute(chat, { activation: "mention", mentionPatterns: ["^omc\\b"] }),
    );

    routeInbound(slackMessage(chat, "1.40", "look at this", [PATH_A]), config, null);
    await deliverRoutedMessages(config, daemonState(), new RateLimiter(100));
    expect(mocks.sendToPane).not.toHaveBeenCalled();

    routeInbound(slackMessage(chat, "1.41", "omc run tests"), config, null);
    await deliverRoutedMessages(config, daemonState(), new RateLimiter(100));

    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
    const sent = String(mocks.sendToPane.mock.calls[0][1]);
    expect(sent).toContain("omc run tests");
    expect(sent).toContain(PATH_A);
  });
});
