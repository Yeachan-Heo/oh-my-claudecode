import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  ChatActivation,
  debounceMsFromEnv,
  InboundBatcher,
  parseReplyRoutes,
  resolveRoute,
  type InboundMessage,
} from "../inbound-router.js";
import { registerMessage, lookupBySessionId } from "../session-registry.js";

const TELEGRAM_ROUTE = {
  platform: "telegram",
  chat: "123",
  target: { pane: "%7" },
  allowFrom: ["42"],
  activation: "always",
};

let registryDir: string;
const originalRegistryDir = process.env.OMC_TEST_REGISTRY_DIR;

beforeEach(() => {
  registryDir = mkdtempSync(join(tmpdir(), "inbound-router-"));
  process.env.OMC_TEST_REGISTRY_DIR = registryDir;
});

afterEach(() => {
  if (originalRegistryDir === undefined) delete process.env.OMC_TEST_REGISTRY_DIR;
  else process.env.OMC_TEST_REGISTRY_DIR = originalRegistryDir;
  rmSync(registryDir, { recursive: true, force: true });
});

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    platform: "telegram",
    chat: "123",
    senderId: "42",
    sender: "alice",
    messageId: "1",
    text: "run tests",
    ...overrides,
  };
}

describe("parseReplyRoutes", () => {
  it("rejects a telegram route without allowFrom, because telegram has no sender check today", () => {
    expect(() => parseReplyRoutes([{ ...TELEGRAM_ROUTE, allowFrom: undefined }])).toThrow(
      "telegram route needs allowFrom",
    );
  });

  it("rejects a target that names both a pane and a session", () => {
    expect(() =>
      parseReplyRoutes([{ ...TELEGRAM_ROUTE, target: { pane: "%7", session: "s1" } }]),
    ).toThrow("exactly one of pane or session");
  });

  it("rejects a mention pattern that is not a regular expression", () => {
    expect(() => parseReplyRoutes([{ ...TELEGRAM_ROUTE, mentionPatterns: ["(unclosed"] }])).toThrow(
      "mentionPatterns[0] is not a valid regular expression",
    );
  });

  it("fills the defaults: chat scope, mention activation, history 50, 4000 characters", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, activation: undefined }]);
    expect(route.scope).toBe("chat");
    expect(route.activation).toBe("mention");
    expect(route.mentionPatterns).toEqual([]);
    expect(route.historyLimit).toBe(50);
    expect(route.maxInjectChars).toBe(4000);
  });

  it("accepts a numeric chat id, which Telegram JSON often carries as a number", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, chat: -100123 }]);
    expect(route.chat).toBe("-100123");
  });
});

describe("resolveRoute", () => {
  it("resolves a session target to the pane of the latest registry entry of that session", () => {
    registerMessage({
      platform: "telegram",
      messageId: "11",
      sessionId: "s1",
      tmuxPaneId: "%9",
      tmuxSessionName: "main",
      event: "session-idle",
      createdAt: new Date().toISOString(),
    });
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, target: { session: "s1" } }]);

    const match = resolveRoute(message(), [route], (sessionId) => lookupBySessionId(sessionId)?.tmuxPaneId);

    expect(match?.paneId).toBe("%9");
  });

  it("returns null for a session that has no registry entry", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, target: { session: "missing" } }]);

    expect(resolveRoute(message(), [route], (sessionId) => lookupBySessionId(sessionId)?.tmuxPaneId)).toBeNull();
  });

  it("ignores a sender outside allowFrom", () => {
    const [route] = parseReplyRoutes([TELEGRAM_ROUTE]);

    expect(resolveRoute(message({ senderId: "99" }), [route], () => undefined)).toBeNull();
  });

  it("keys a sender-scoped route per sender and a chat-scoped route per chat", () => {
    const [bySender] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, scope: "sender", allowFrom: ["42", "43"] }]);
    const [byChat] = parseReplyRoutes([TELEGRAM_ROUTE]);

    expect(resolveRoute(message({ senderId: "43" }), [bySender], () => undefined)?.key).toBe(
      "telegram:123:sender:43",
    );
    expect(resolveRoute(message(), [byChat], () => undefined)?.key).toBe("telegram:123");
  });

  it("keys a thread-scoped route by the forum topic", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, scope: "thread", thread: "5" }]);

    expect(resolveRoute(message({ thread: "5" }), [route], () => undefined)?.key).toBe("telegram:123:thread:5");
    expect(resolveRoute(message({ thread: "6" }), [route], () => undefined)).toBeNull();
  });
});

describe("InboundBatcher", () => {
  const ROUTE_MATCH = { route: parseReplyRoutes([TELEGRAM_ROUTE])[0], key: "telegram:123", paneId: "%7" };

  function batcherAt(clock: { now: number }): InboundBatcher {
    return new InboundBatcher({ debounceMs: 1000, now: () => clock.now });
  }

  it("holds one sender's texts until the debounce passes, then joins them with ' / '", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    clock.now = 300;
    batcher.push(message({ messageId: "2", text: "b" }), ROUTE_MATCH);
    clock.now = 600;
    batcher.push(message({ messageId: "3", text: "c" }), ROUTE_MATCH);

    clock.now = 900;
    expect(batcher.flush()).toEqual([]);
    clock.now = 1700;
    const batches = batcher.flush();
    expect(batches).toHaveLength(1);
    expect(batches[0].text).toBe("a / b / c");
    expect(batches[0].match.paneId).toBe("%7");
  });

  it("sends a slash command at once and leaves the sender's pending texts in their debounce", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    clock.now = 100;
    batcher.push(message({ messageId: "2", text: "/status" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/status"]);
    clock.now = 1100;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["a"]);
  });

  it("drops a repeated message id within 20 minutes and accepts it again after 21", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);
    const repeated = message({ messageId: "77", text: "hi" });

    expect(batcher.push(repeated, ROUTE_MATCH)).toBe(true);
    clock.now = 20 * 60 * 1000 - 1;
    expect(batcher.push(repeated, ROUTE_MATCH)).toBe(false);
    clock.now = 21 * 60 * 1000;
    expect(batcher.push(repeated, ROUTE_MATCH)).toBe(true);
  });

  it("keeps at most 5000 dedup keys", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);

    for (let index = 0; index < 5001; index++) {
      batcher.push(message({ messageId: String(index), text: "x" }), ROUTE_MATCH);
    }

    expect(batcher.dedupSize).toBe(5000);
  });
});

describe("debounceMsFromEnv", () => {
  const original = process.env.OMC_REPLY_DEBOUNCE_MS;
  afterEach(() => {
    if (original === undefined) delete process.env.OMC_REPLY_DEBOUNCE_MS;
    else process.env.OMC_REPLY_DEBOUNCE_MS = original;
  });

  it("defaults to 1500 ms and takes a non-negative integer from OMC_REPLY_DEBOUNCE_MS", () => {
    delete process.env.OMC_REPLY_DEBOUNCE_MS;
    expect(debounceMsFromEnv()).toBe(1500);
    process.env.OMC_REPLY_DEBOUNCE_MS = "250";
    expect(debounceMsFromEnv()).toBe(250);
    process.env.OMC_REPLY_DEBOUNCE_MS = "soon";
    expect(debounceMsFromEnv()).toBe(1500);
  });
});

describe("ChatActivation", () => {
  const ROUTE = parseReplyRoutes([
    { ...TELEGRAM_ROUTE, chat: "-100", allowFrom: ["42"], activation: "mention", mentionPatterns: ["@omc_bot"] },
  ])[0];
  const MATCH = { route: ROUTE, key: "telegram:-100", paneId: "%7" };
  const from = (sender: string, senderId: string, text: string): InboundMessage =>
    message({ chat: "-100", sender, senderId, messageId: `${sender}-${text}`, text });

  it("injects only a mention and keeps the other messages as context", () => {
    const activation = new ChatActivation();

    expect(activation.consider(MATCH, [from("alice", "43", "hi")])).toEqual([]);
    expect(activation.consider(MATCH, [from("bob", "44", "deploy?")])).toEqual([]);
    expect(activation.consider(MATCH, [from("carol", "45", "@omc_bot status")])).toEqual([
      "[Chat messages since your last reply - for context] alice: hi | bob: deploy? " +
        "[Current message - respond to this] carol: @omc_bot status",
    ]);
    expect(activation.consider(MATCH, [from("dave", "46", "thanks")])).toEqual([]);
  });

  it("treats a reply to a message of the bot as a mention", () => {
    const activation = new ChatActivation();
    const reply = { ...from("erin", "47", "yes"), replyToBot: true };

    expect(activation.consider(MATCH, [reply])).toEqual(["[Current message - respond to this] erin: yes"]);
  });

  it("drops the oldest context so the injection fits maxInjectChars and keeps the current message", () => {
    const activation = new ChatActivation();
    const route = parseReplyRoutes([
      {
        ...TELEGRAM_ROUTE,
        chat: "-100",
        allowFrom: ["42"],
        activation: "mention",
        mentionPatterns: ["@omc_bot"],
        maxInjectChars: 4000,
      },
    ])[0];
    const matchWide = { route, key: "telegram:-100", paneId: "%7" };
    for (let index = 0; index < 60; index++) {
      activation.consider(matchWide, [from(`u${index}`, `${100 + index}`, "x".repeat(100))]);
    }

    const [text] = activation.consider(matchWide, [from("carol", "45", "@omc_bot status")]);

    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text.endsWith("[Current message - respond to this] carol: @omc_bot status")).toBe(true);
    expect(text).toContain("u59: ");
    expect(text).not.toContain("u0: ");
  });

  it("changes the activation only when the owner (first allowFrom id) asks, and never injects the command", () => {
    const activation = new ChatActivation();
    const mentionOnly = { ...MATCH, route: { ...ROUTE, activation: "mention" as const } };

    expect(activation.consider(mentionOnly, [from("bob", "43", "/activation always")])).toEqual([]);
    expect(activation.consider(mentionOnly, [from("bob", "43", "hi")])).toEqual([]);

    expect(activation.consider(mentionOnly, [from("alice", "42", "/activation always")])).toEqual([]);
    expect(activation.consider(mentionOnly, [from("bob", "43", "hi")])).toEqual(["hi"]);
  });

  it("clears the context after an injection, so the next mention carries only what came after it", () => {
    const activation = new ChatActivation();

    activation.consider(MATCH, [from("alice", "43", "hi")]);
    activation.consider(MATCH, [from("carol", "45", "@omc_bot first")]);

    expect(activation.consider(MATCH, [from("carol", "45", "@omc_bot second")])).toEqual([
      "[Current message - respond to this] carol: @omc_bot second",
    ]);
  });

  it("counts the encoded text against maxInjectChars, so context that pushes the pane text over the budget is dropped", () => {
    const activation = new ChatActivation();
    const route = parseReplyRoutes([
      {
        ...TELEGRAM_ROUTE,
        chat: "-100",
        allowFrom: ["42"],
        activation: "mention",
        mentionPatterns: ["@omc_bot"],
        maxInjectChars: 200,
      },
    ])[0];
    const narrow = { route, key: "telegram:-100", paneId: "%7" };
    const encode = (text: string) => `[reply:telegram] ${text}`;

    activation.consider(narrow, [from("alice", "43", "hi")], encode);
    const [text] = activation.consider(narrow, [from("carol", "45", `@omc_bot ${"m".repeat(80)} END`)], encode);

    expect(encode(text).length).toBeLessThanOrEqual(200);
    expect(text.endsWith(" END")).toBe(true);
  });
});

describe("parseReplyRoutes for slack-bot", () => {
  it("refuses a slack-bot route in mention mode without mentionPatterns", () => {
    expect(() =>
      parseReplyRoutes([{ platform: "slack-bot", chat: "C1", target: { pane: "%7" }, allowFrom: ["U1"] }]),
    ).toThrow(/needs mentionPatterns/);
  });
});
