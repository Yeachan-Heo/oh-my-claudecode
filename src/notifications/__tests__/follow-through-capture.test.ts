import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync } from "fs";
import type { EventEmitter } from "events";
import { openInbox } from "../../features/commitments/inbox.js";
import {
  pollDiscord,
  pollTelegram,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

// The follow-through capture of the reply listener: a message is stored only from a configured source chat, and on
// Discord and Telegram only from the chat or senders the listener is authorized for.
const telegram = vi.hoisted(() => ({ updates: [] as unknown[] }));
const sandbox = vi.hoisted(() => {
  const root = `${process.env.TMPDIR ?? "/tmp"}/omc-follow-capture-${process.pid}`;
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
  getFollowThroughConfig: () => ({ ownerId: "42", sources: ["tg:123", "tg:-5", "dc:555"] }),
}));

const rateLimiter = { canProceed: () => true } as unknown as Parameters<typeof pollTelegram>[2];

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
});
