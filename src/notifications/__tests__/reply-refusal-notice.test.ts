import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplyListenerDaemonConfig, ReplyListenerState } from "../reply-listener.js";
import type { SessionMapping } from "../session-registry.js";

// One fake Telegram endpoint: getUpdates returns the queued batches, sendMessage succeeds. Every request is recorded.
const telegram = vi.hoisted(() => ({
  batches: [] as unknown[][],
  requests: [] as Array<{ method: string; path: string; body: string }>,
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  const answer = (callback: (res: unknown) => void, body: Buffer) => {
    setImmediate(() => {
      const res = new EventEmitter() as import("node:events").EventEmitter & Record<string, unknown>;
      res.statusCode = 200;
      res.resume = () => {};
      callback(res);
      res.emit("data", body);
      res.emit("end");
    });
  };
  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  return {
    request: vi.fn((options: { path: string; method?: string }, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as import("node:events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        end(chunk?: Buffer | string): void;
      };
      const path = options.path;
      const method = options.method ?? "GET";
      let body = "";
      req.write = (chunk: Buffer | string) => {
        body += chunk.toString();
        return true;
      };
      req.destroy = () => {};
      req.end = () => {
        telegram.requests.push({ method, path, body });
        if (path.includes("/getUpdates")) {
          answer(callback, json({ ok: true, result: telegram.batches.shift() ?? [] }));
        } else {
          answer(callback, json({ ok: true, result: { message_id: 901 } }));
        }
      };
      return req;
    }),
  };
});

// The pane content is set per test: a pane with the agent's framed input field accepts a reply, a pane without it does not.
const pane = vi.hoisted(() => ({ content: "" }));
const mockSendToPane = vi.fn((_paneId: string, _text: string, _enter: boolean) => true);
vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
  capturePaneContent: () => pane.content,
  sendToPane: (paneId: string, text: string, enter: boolean) => mockSendToPane(paneId, text, enter),
}));

const TOKEN = "123456:ABC_def-GHI";
const CHAT_ID = "-1001";
const SENDER_ID = "555";
const REFUSAL = "Your reply was not delivered to the agent. Send it again when the agent is idle.";
const PANEL_ACCEPTING_REPLY = "Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n";
const PANEL_REFUSING_REPLY = "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel";

type ReplyModule = typeof import("../reply-listener.js");
type RegistryModule = typeof import("../session-registry.js");

let home: string;
let reply: ReplyModule;
let registry: RegistryModule;
let oldEnv: Record<string, string | undefined>;

function textUpdate(updateId: number, text: string): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: 600 + updateId,
      chat: { id: Number(CHAT_ID) },
      from: { id: Number(SENDER_ID) },
      reply_to_message: { message_id: 77 },
      text,
    },
  };
}

function daemonConfig(): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    includePrefix: true,
    maxMessageLength: 500,
    rateLimitPerMinute: 60,
    pollIntervalMs: 2000,
    telegramBotToken: TOKEN,
    telegramChatId: CHAT_ID,
    authorizedTelegramUserIds: [SENDER_ID],
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: [],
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

/** The texts the listener posted to the chat, each with the message it replied to. */
function chatMessages(): Array<{ chat_id: string; text: string; reply_to_message_id: number }> {
  return telegram.requests
    .filter((request) => request.path.endsWith("/sendMessage"))
    .map((request) => JSON.parse(request.body));
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "omc-reply-refusal-"));
  oldEnv = { OMC_HOME: process.env.OMC_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  reply = await import("../reply-listener.js");
  registry = await import("../session-registry.js");
});

beforeEach(() => {
  telegram.batches.length = 0;
  telegram.requests.length = 0;
  mockSendToPane.mockClear();
  registry.registerMessage({
    platform: "telegram",
    messageId: "77",
    sessionId: "s1",
    tmuxPaneId: "%42",
    tmuxSessionName: "main",
    event: "session-idle",
    createdAt: new Date().toISOString(),
  } satisfies SessionMapping);
});

afterAll(() => {
  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("a reply the agent panel does not accept is refused on the chat", () => {
  it("tells the sender on the chat, as a reply to their message, and types nothing into the panel", async () => {
    pane.content = PANEL_REFUSING_REPLY;
    telegram.batches.push([textUpdate(10, "list the files")]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(mockSendToPane).not.toHaveBeenCalled();
    expect(chatMessages()).toEqual([{ chat_id: CHAT_ID, text: REFUSAL, reply_to_message_id: 610 }]);
    expect(state.messagesInjected).toBe(0);
    expect(state.errors).toBe(1);
    expect(state.telegramLastUpdateId).toBe(10);
  });

  it("sends no refusal when the panel accepts the reply", async () => {
    pane.content = PANEL_ACCEPTING_REPLY;
    telegram.batches.push([textUpdate(20, "list the files")]);
    const state = daemonState();

    await reply.pollTelegram(daemonConfig(), state, new reply.RateLimiter(60));

    expect(mockSendToPane).toHaveBeenCalledTimes(1);
    expect(chatMessages().map((message) => message.text)).not.toContain(REFUSAL);
    expect(state.messagesInjected).toBe(1);
    expect(state.telegramLastUpdateId).toBe(20);
  });
});
