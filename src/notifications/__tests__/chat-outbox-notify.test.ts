/**
 * The chat queue on the notification path (src/notifications/index.ts). With OMC_NOTIFY_OUTBOX=1 a failed chat send is
 * queued for a later try, and a session-end message goes to the queue at once. Without the switch nothing changes.
 * Telegram is answered by a fake https module, Discord and Slack by a fake fetch, the chat worker's clock and sleep are injected, and the session registry
 * and the worker spawn are recorded instead of run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enqueueChat, runChatOutbox, type ChatEntry } from "../chat-outbox.js";
import { sendDiscordBot, sendSlackBot, sendTelegram } from "../dispatcher.js";
import { notify, willRetryByItself } from "../index.js";
import { outboxRoot } from "../outbox.js";
import type { DispatchResult, NotificationResult } from "../types.js";

// Telegram: each request body is recorded, and the answer comes from the test.
const telegram = vi.hoisted(() => ({
  bodies: [] as string[],
  answer: (_body: string, _n: number): { status: number; body: string } | { error: string } => ({
    status: 200,
    body: '{"ok":true,"result":{"message_id":77}}',
  }),
}));
vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: (_options: unknown, callback: (res: unknown) => void) => {
      const req = Object.assign(new EventEmitter(), {
        write: (chunk: string) => {
          telegram.bodies.push(chunk);
          return true;
        },
        end: () => {
          const answer = telegram.answer(telegram.bodies.at(-1) ?? "", telegram.bodies.length);
          setImmediate(() => {
            if ("error" in answer) {
              req.emit("error", new Error(answer.error));
              return;
            }
            const res = Object.assign(new EventEmitter(), { statusCode: answer.status, headers: {} });
            callback(res);
            res.emit("data", Buffer.from(answer.body));
            res.emit("end");
          });
        },
        destroy: () => undefined,
      });
      return req;
    },
  };
});

// The registry is recorded: a reply to a sent message registers its mapping there.
const registry = vi.hoisted(() => ({ registered: [] as Array<Record<string, unknown>> }));
vi.mock("../session-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-registry.js")>()),
  registerMessage: (mapping: Record<string, unknown>) => {
    registry.registered.push(mapping);
  },
}));

// The worker spawn is recorded: a test must not start a detached process.
const spawned = vi.hoisted(() => ({ calls: [] as boolean[] }));
vi.mock("../outbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../outbox.js")>()),
  spawnOutboxFlush: (chat: boolean = false) => {
    spawned.calls.push(chat);
  },
}));

vi.mock("../tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tmux.js")>()),
  getCurrentTmuxPaneId: () => null,
  getCurrentTmuxSession: () => null,
}));

const secretStore = vi.hoisted(() => ({ current: null as null | { literals: string[]; notice: string; withheld: string } }));
vi.mock("../../../scripts/lib/secret-literals.mjs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    loadSecretLiterals: (...args: unknown[]) =>
      secretStore.current ?? (actual.loadSecretLiterals as (...rest: unknown[]) => unknown)(...args),
  };
});

// While set, every atomic write fails the way a full disk does.
const failWrites = vi.hoisted(() => ({ current: false }));
vi.mock("../../lib/atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: unknown[]) => {
      if (failWrites.current) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return (actual.atomicWriteFileSync as (...rest: unknown[]) => unknown)(...args);
    },
  };
});

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../reply-listener.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    logReplyListener: (line: string) => {
      logged.lines.push(line);
    },
  };
});

const ECONNREFUSED = { error: "connect ECONNREFUSED 149.154.167.220:443" } as const;
const UNAUTHORIZED = { status: 401, body: '{"ok":false,"error_code":401,"description":"Unauthorized"}' } as const;
const REFUSED_FOR_GOOD = { status: 400, body: '{"ok":false,"description":"Bad Request: chat not found"}' } as const;

let home: string;
let restoreEnv: () => void;

/** Removes the OMC_* variables and the Claude Code session variables, so the switches are the test's own. */
function isolateEnv(): () => void {
  const owned = (key: string): boolean => key.startsWith("OMC_") || key === "CLAUDE_CONFIG_DIR" || key === "CLAUDE_CODE_SESSION_ID";
  const saved = Object.entries(process.env).filter(([key]) => owned(key));
  for (const [key] of saved) delete process.env[key];
  return () => {
    for (const key of Object.keys(process.env)) if (owned(key)) delete process.env[key];
    for (const [key, value] of saved) process.env[key] = value;
  };
}

/** The notifications config: one Telegram chat, which the switches OMC_TELEGRAM=1 turn on. */
function writeConfig(botToken = "123456:TESTTOKEN"): void {
  const raw = {
    notifications: {
      enabled: true,
      telegram: { enabled: true, botToken, chatId: "chat-1" },
    },
  };
  writeFileSync(join(home, "claude", ".omc-config.json"), JSON.stringify(raw));
}

const chatDir = (): string => join(outboxRoot(), "chat");

function queueFiles(): string[] {
  const dir = chatDir();
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function queuedEntry(): ChatEntry {
  return JSON.parse(readFileSync(join(chatDir(), queueFiles()[0]), "utf8")) as ChatEntry;
}

/** A failed alert to the chat of the test config, sent by the notification path as a hook sends it. */
const question = (): Promise<DispatchResult> =>
  notify("ask-user-question", { sessionId: "s1", tmuxPaneId: "%7", message: "Question?" }) as Promise<DispatchResult>;

/** The session-end message of the same session, as the Stop hook sends it. */
const sessionEnd = (): Promise<DispatchResult> =>
  notify("session-end", { sessionId: "s1", tmuxPaneId: "%7", message: "Session ended" }) as Promise<DispatchResult>;

/** The worker, one pass, at a time when the queued retry is due. */
const runLater = () => runChatOutbox({ once: true, now: () => Date.now() + 60_000 });

beforeEach(() => {
  restoreEnv = isolateEnv();
  home = mkdtempSync(join(tmpdir(), "omc-chat-notify-"));
  mkdirSync(join(home, "claude"), { recursive: true });
  process.env.OMC_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  process.env.OMC_NOTIFY_OUTBOX = "1";
  process.env.OMC_TELEGRAM = "1";
  process.env.OMC_NOTIFY_VERBOSITY = "verbose";
  writeConfig();
  telegram.bodies.length = 0;
  logged.lines.length = 0;
  telegram.answer = () => ({ status: 200, body: '{"ok":true,"result":{"message_id":77}}' });
  registry.registered.length = 0;
  spawned.calls.length = 0;
  secretStore.current = null;
  failWrites.current = false;
});

afterEach(() => {
  secretStore.current = null;
  failWrites.current = false;
  restoreEnv();
  rmSync(home, { recursive: true, force: true });
});

describe("notify() with the chat queue", () => {
  it("queues a refused Telegram alert; the direct try is the only request until the worker sends it with its reply mapping", async () => {
    telegram.answer = () => ECONNREFUSED;

    const result = await question();

    expect(result.anySuccess).toBe(true);
    expect(result.results).toEqual([expect.objectContaining({ platform: "telegram", success: false, queued: true })]);
    expect(telegram.bodies).toHaveLength(1);
    expect(queueFiles()).toHaveLength(1);
    expect(spawned.calls).toEqual([true]);

    telegram.answer = () => ({ status: 200, body: '{"ok":true,"result":{"message_id":77}}' });
    const report = await runLater();

    expect(telegram.bodies).toHaveLength(2);
    expect(telegram.bodies[1]).toContain("Question?");
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 1, pending: 0 });
    expect(registry.registered).toEqual([
      expect.objectContaining({ platform: "telegram", messageId: "77", sessionId: "s1", tmuxPaneId: "%7", event: "ask-user-question" }),
    ]);
  });

  // A guard: this passes on today's code too. Without the switch a failed send must stay exactly as it was.
  it("leaves a failed send as it was without the switch: no queued flag, no queue, no worker", async () => {
    delete process.env.OMC_NOTIFY_OUTBOX;
    telegram.answer = () => ECONNREFUSED;

    const result = await question();

    expect(result.anySuccess).toBe(false);
    expect(result.results[0]).toMatchObject({ platform: "telegram", success: false });
    expect(result.results[0].queued).toBeUndefined();
    expect(telegram.bodies).toHaveLength(1);
    expect(existsSync(chatDir())).toBe(false);
    expect(spawned.calls).toEqual([]);
  });

  // Session-end goes to the queue at once: no request and one entry. The worker starts before the direct sends and again after them.
  it("queues a session-end message for Telegram at once: no request, one entry, accepted for delivery", async () => {
    const result = await sessionEnd();

    expect(telegram.bodies).toHaveLength(0);
    expect(queueFiles()).toHaveLength(1);
    expect(result.anySuccess).toBe(true);
    expect(result.results).toEqual([{ platform: "telegram", success: false, queued: true }]);
    expect(spawned.calls).toEqual([true, true]);
  });

  // A guard: this passes on today's code too. A session-end message the queue refuses must still be sent directly.
  it("sends a session-end message directly when the queue is full", async () => {
    for (let i = 0; i < 200; i += 1) {
      expect(
        enqueueChat({
          purpose: "alert",
          platform: "discord-bot",
          target: "chan-full",
          event: "session-stop",
          ownerSessionId: "s0",
          sessionIds: ["s0"],
          parts: [`queued ${i}`],
        }),
      ).toBe(true);
    }

    const result = await sessionEnd();

    expect(telegram.bodies).toHaveLength(1);
    expect(result.results).toEqual([expect.objectContaining({ platform: "telegram", success: true })]);
    expect(queueFiles()).toHaveLength(200);
  });

  // A guard: this passes on today's code too. An unreadable secret store means the text cannot be masked, so nothing is queued.
  it("sends a session-end message directly when the secret store cannot be read", async () => {
    secretStore.current = { literals: [], notice: "secret store unreadable", withheld: "" };

    const result = await sessionEnd();

    expect(telegram.bodies).toHaveLength(1);
    expect(result.results).toEqual([expect.objectContaining({ platform: "telegram", success: true })]);
    expect(queueFiles()).toEqual([]);
  });

  // A guard: this passes on today's code too. A queue that cannot write keeps the failed result and sends nothing more.
  it("keeps the failed result when the queue cannot write the entry", async () => {
    failWrites.current = true;
    telegram.answer = () => ECONNREFUSED;

    const result = await question();

    expect(result.anySuccess).toBe(false);
    expect(result.results[0].queued).toBeUndefined();
    expect(telegram.bodies).toHaveLength(1);
    expect(queueFiles()).toEqual([]);
    expect(spawned.calls).toEqual([]);
  });

  // A guard: this passes on today's code too. A refusal the chat gives for good (HTTP 400) has no retry hint and is not queued.
  it("does not queue a refusal that is final", async () => {
    telegram.answer = () => REFUSED_FOR_GOOD;

    const result = await question();

    expect(result.anySuccess).toBe(false);
    expect(result.results[0].queued).toBeUndefined();
    expect(result.results[0].retry).toBeUndefined();
    expect(queueFiles()).toEqual([]);
    expect(spawned.calls).toEqual([]);
  });

  // A 503 stops the series before part two: only that part is queued, the part already sent is not.
  it("queues only the unsent parts of a split message", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    telegram.answer = (_body, n) =>
      n === 1 ? { status: 200, body: '{"ok":true,"result":{"message_id":77}}' } : { status: 503, body: '{"ok":false}' };
    const text = `${"a".repeat(3000)}\n${"b".repeat(3000)}`;

    const result = (await notify("ask-user-question", {
      sessionId: "s1",
      tmuxPaneId: "%7",
      message: text,
    })) as DispatchResult;

    expect(telegram.bodies).toHaveLength(2);
    expect(result.results[0]).toMatchObject({ platform: "telegram", success: false, queued: true, retry: { delivered: "no" } });
    expect(queueFiles()).toHaveLength(1);
    const parts = queuedEntry().parts;
    expect(parts).toHaveLength(1);
    expect(parts[0]).toContain("bbb");
    expect(parts[0]).not.toContain("aaa");
  });

  it("queues the uncertain part and the unsent parts of a split message, in order", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    telegram.answer = (_body, n) =>
      n === 1 ? { status: 200, body: '{"ok":true,"result":{"message_id":77}}' } : { status: 500, body: '{"ok":false}' };
    const text = `${"a".repeat(3000)}\n${"b".repeat(3000)}\n${"c".repeat(3000)}`;

    const result = (await notify("ask-user-question", {
      sessionId: "s1",
      tmuxPaneId: "%7",
      message: text,
    })) as DispatchResult;

    expect(telegram.bodies).toHaveLength(2);
    expect(result.results[0]).toMatchObject({ platform: "telegram", success: false, queued: true, retry: { delivered: "unknown" } });
    expect(queueFiles()).toHaveLength(1);
    const parts = queuedEntry().parts;
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain("bbb");
    expect(parts[0]).not.toContain("ccc");
    expect(parts[1]).toContain("ccc");
    expect(parts[1]).not.toContain("bbb");
  });

  it("does not count a network failure as repeated by the queue while the chat waits for a new key", async () => {
    telegram.answer = () => UNAUTHORIZED;
    await question();
    expect(queueFiles()).toHaveLength(1);
    expect(queuedEntry().refusedKey).toEqual(expect.any(String));

    telegram.answer = () => ECONNREFUSED;
    const result = await question();

    expect(result.results[0]).toMatchObject({
      platform: "telegram",
      success: false,
      queued: true,
      retry: { delivered: "no", refusedKey: true },
    });
    expect(willRetryByItself(result.results[0])).toBe(false);
    expect(queueFiles()).toHaveLength(2);
  });

  // A guard: this passes on today's code too. With a new key the chat is no longer held, so the queue repeats the failure.
  it("counts a network failure as repeated by the queue once the chat has a new key", async () => {
    telegram.answer = () => UNAUTHORIZED;
    await question();
    writeConfig("123456:NEWTOKEN");
    telegram.answer = () => ECONNREFUSED;

    const result = await question();

    expect(result.results[0]).toMatchObject({ platform: "telegram", success: false, queued: true });
    expect(result.results[0].retry?.refusedKey).toBeUndefined();
    expect(willRetryByItself(result.results[0])).toBe(true);
  });
});

type Platform = "telegram" | "discord-bot" | "slack-bot";
type Answer = { status: number; body: string };

const PLATFORMS: Platform[] = ["telegram", "discord-bot", "slack-bot"];
const TARGET: Record<Platform, string> = { telegram: "chat-1", "discord-bot": "chan-d", "slack-bot": "chan-s" };
// The target a queued chat carries, as chatTarget gives it: "<bot id>:<chat id>" for Telegram, the channel id for the others.
const QUEUE_TARGET: Record<Platform, string> = { ...TARGET, telegram: `123456:${TARGET.telegram}` };
// Text length of one part, so that a message of three lines splits in three under each platform's limit.
const PART_SIZE: Record<Platform, number> = { telegram: 3000, "discord-bot": 1500, "slack-bot": 5000 };
const SENT: Record<Platform, Answer> = {
  telegram: { status: 200, body: '{"ok":true,"result":{"message_id":77}}' },
  "discord-bot": { status: 200, body: '{"id":"77"}' },
  "slack-bot": { status: 200, body: '{"ok":true,"ts":"77.0"}' },
};
// A part refused for this text alone, and a refusal of the whole chat, as each platform answers them.
const REFUSED: Record<Platform, Record<"part" | "chat", Answer>> = {
  telegram: {
    part: { status: 400, body: '{"ok":false,"description":"Bad Request: message is too long"}' },
    chat: { status: 403, body: '{"ok":false,"description":"Forbidden: bot was blocked by the user"}' },
  },
  "discord-bot": {
    part: { status: 400, body: '{"code":50035,"message":"Invalid Form Body"}' },
    chat: { status: 403, body: '{"code":50001,"message":"Missing Access"}' },
  },
  "slack-bot": {
    part: { status: 200, body: '{"ok":false,"error":"msg_too_long"}' },
    chat: { status: 200, body: '{"ok":false,"error":"channel_not_found"}' },
  },
};

// Discord and Slack answer through fetch: the fake records each request body and answers with `chatApi.answer`.
const chatApi = { bodies: [] as string[], answer: (_body: string): Answer => ({ status: 200, body: "{}" }) };

/** Replaces fetch for the test: every request body is recorded, and the answer comes from `chatApi.answer`. */
function stubChatApi(): void {
  chatApi.bodies.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      chatApi.bodies.push(body);
      const answer = chatApi.answer(body);
      return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
    }),
  );
}

/** Every platform answers the same way: a request whose text holds the marker is refused with the scope, the others are sent. */
function refuseMarked(platform: Platform, marker: string, scope: "part" | "chat"): void {
  const answer = (body: string): Answer => (body.includes(marker) ? REFUSED[platform][scope] : SENT[platform]);
  telegram.answer = (body) => answer(body);
  chatApi.answer = answer;
}

/** The request bodies the platform received, in order. */
function requestsOf(platform: Platform): string[] {
  return platform === "telegram" ? telegram.bodies : chatApi.bodies;
}

/** Queues one alert to the chat of the platform, with its parts in send order. */
function queueParts(platform: Platform, parts: string[]): void {
  expect(
    enqueueChat({
      purpose: "alert",
      platform,
      target: QUEUE_TARGET[platform],
      event: "ask-user-question",
      ownerSessionId: "s1",
      sessionIds: ["s1"],
      parts,
    }),
  ).toBe(true);
}

/** Writes the notifications config with the given platform blocks. */
function writeNotifications(blocks: Record<string, unknown>): void {
  writeFileSync(join(home, "claude", ".omc-config.json"), JSON.stringify({ notifications: { enabled: true, ...blocks } }));
}

/** Sends one split message through the platform's own sender, with the channel split on (OMC_CHANNEL_MEDIA=1). */
function sendSplit(platform: Platform, message: string): Promise<NotificationResult> {
  const payload = { event: "ask-user-question", message, sessionId: "s1", tmuxPaneId: "%7" } as never;
  if (platform === "telegram") {
    return sendTelegram({ enabled: true, botToken: "123456:TESTTOKEN", chatId: TARGET.telegram } as never, payload);
  }
  if (platform === "discord-bot") {
    return sendDiscordBot({ enabled: true, botToken: "discord-token", channelId: TARGET["discord-bot"] } as never, payload);
  }
  return sendSlackBot({ enabled: true, botToken: "xoxb-test", channelId: TARGET["slack-bot"] } as never, payload);
}

/** Three parts, one per line, each of the platform's part size. */
const splitMessage = (platform: Platform): string => ["a", "b", "c"].map((c) => c.repeat(PART_SIZE[platform])).join("\n");

describe("a split message with a part the chat refuses", () => {
  beforeEach(() => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    stubChatApi();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(PLATFORMS)("%s: stops at a refused part, and returns only the parts after it as unsent", async (platform) => {
    refuseMarked(platform, "bbb", "part");

    const result = await sendSplit(platform, splitMessage(platform));

    const bodies = requestsOf(platform);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain("aaa");
    expect(bodies[1]).toContain("bbb");
    expect(result.success).toBe(false);
    expect(result.retry).toEqual({ delivered: "no", unsent: [expect.stringContaining("ccc")] });
    expect(result.messageIds).toHaveLength(1);
  });

  it.each(PLATFORMS)("%s: ends the series at its first request when the chat refuses the whole chat", async (platform) => {
    refuseMarked(platform, "aaa", "chat");

    const result = await sendSplit(platform, splitMessage(platform));

    expect(requestsOf(platform)).toHaveLength(1);
    expect(result.success).toBe(false);
    expect(result.retry).toBeUndefined();
    expect(result.messageIds).toEqual([]);
  });
});

describe("the chat worker, per platform, when a queued part is refused", () => {
  beforeEach(() => {
    writeNotifications({
      telegram: { enabled: true, botToken: "123456:TESTTOKEN", chatId: TARGET.telegram },
      "discord-bot": { enabled: true, botToken: "discord-token", channelId: TARGET["discord-bot"] },
      "slack-bot": { enabled: true, botToken: "xoxb-test", channelId: TARGET["slack-bot"] },
    });
    stubChatApi();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(PLATFORMS)("%s: skips a part refused for this text alone and sends the parts after it, in order, once each", async (platform) => {
    refuseMarked(platform, "bad part", "part");
    queueParts(platform, ["first part", "bad part", "third part"]);
    const sleep = vi.fn(async () => undefined);

    const report = await runChatOutbox({ sleep });

    const bodies = requestsOf(platform);
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toContain("first part");
    expect(bodies[1]).toContain("bad part");
    expect(bodies[2]).toContain("third part");
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 2, dropped: 1, pending: 0 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(PLATFORMS)("%s: ends an entry the chat refuses as a whole at its first request, with one log line", async (platform) => {
    refuseMarked(platform, "chat part", "chat");
    queueParts(platform, ["chat part", "second part", "third part"]);
    const sleep = vi.fn(async () => undefined);

    const report = await runChatOutbox({ sleep });

    expect(requestsOf(platform)).toHaveLength(1);
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 0, dropped: 1, pending: 0 });
    expect(sleep).not.toHaveBeenCalled();
    expect(logged.lines).toHaveLength(1);
    expect(logged.lines[0]).toContain("chat refused, entry dropped");
  });
});
