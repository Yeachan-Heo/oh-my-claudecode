import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  ChatActivation,
  debounceMsFromEnv,
  InboundBatcher,
  isUrgentCommand,
  parseReplyRoutes,
  parseRouteRecipient,
  resolveRoute,
  toBatch,
  type Consideration,
  type Injection,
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

/** The texts a consideration types into the pane. */
const texts = (considered: Consideration): string[] => considered.injections.map((injection) => injection.text);

describe("resolveRoute with a session target", () => {
  it("takes a session whose registry entry has an empty pane id as no pane", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, target: { session: "run-1" } }]);

    expect(resolveRoute(message(), [route], () => "")?.paneId).toBeNull();
  });

  it("returns the pane of the session's registry entry", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, target: { session: "run-1" } }]);

    expect(resolveRoute(message(), [route], () => "%9")?.paneId).toBe("%9");
  });
});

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

  it("returns a match without a pane for a session that has no registry entry", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, target: { session: "missing" } }]);

    const match = resolveRoute(message(), [route], (sessionId) => lookupBySessionId(sessionId)?.tmuxPaneId);

    expect(match?.paneId).toBeNull();
  });

  it("gives a message to the route that covers it even when that route has no pane", () => {
    const [topic, general] = parseReplyRoutes([
      { ...TELEGRAM_ROUTE, thread: "5", target: { session: "missing" } },
      { ...TELEGRAM_ROUTE, target: { pane: "%2" } },
    ]);

    const match = resolveRoute(message({ thread: "5" }), [topic, general], () => undefined);

    expect(match?.route).toBe(topic);
    expect(match?.paneId).toBeNull();
  });

  it("ignores a sender outside allowFrom", () => {
    const [route] = parseReplyRoutes([TELEGRAM_ROUTE]);

    expect(resolveRoute(message({ senderId: "99" }), [route], () => undefined)).toBeNull();
  });

  it("keys a sender-scoped route per sender and a chat-scoped route per chat", () => {
    const [bySender] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, scope: "sender", allowFrom: ["42", "43"] }]);
    const [byChat] = parseReplyRoutes([TELEGRAM_ROUTE]);

    expect(resolveRoute(message({ senderId: "43" }), [bySender], () => undefined)?.key).toBe(
      "route:0:telegram:123:thread=:pane=%7|telegram:123:sender:43",
    );
    expect(resolveRoute(message(), [byChat], () => undefined)?.key).toBe("route:0:telegram:123:thread=:pane=%7|telegram:123");
  });

  it("keys a thread-scoped route by the forum topic", () => {
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, scope: "thread", thread: "5" }]);

    expect(resolveRoute(message({ thread: "5" }), [route], () => undefined)?.key).toBe(
      "route:0:telegram:123:thread=5:pane=%7|telegram:123:thread:5",
    );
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

  it("keeps the messages of a joined batch, so each keeps its queue row", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);

    batcher.push(message({ messageId: "1", text: "a", row: 11 }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", text: "b", row: 12 }), ROUTE_MATCH);
    clock.now = 1000;

    expect(batcher.flush()[0].messages.map((item) => item.row)).toEqual([11, 12]);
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

  it("sends /approve and /deny at once, not behind the sender's pending texts", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, slashKeepsOrder: () => true });

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    clock.now = 100;
    batcher.push(message({ messageId: "2", text: "/approve" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "3", text: "/deny" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/approve", "/deny"]);
    clock.now = 1100;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["a"]);
  });

  it("drops the sender's pending texts on /stop: they are not typed after the stop and are handed out as dropped", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({
      debounceMs: 1000,
      now: () => clock.now,
      slashKeepsOrder: () => true,
      stopInterrupts: () => ({}),
    });

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    clock.now = 100;
    batcher.push(message({ messageId: "2", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    clock.now = 1100;
    expect(batcher.flush()).toEqual([]);
    expect(batcher.takeDropped().dropped.map((batch) => batch.messages.map((item) => item.messageId))).toEqual([["1"]]);
    expect(batcher.takeDropped()).toEqual({ dropped: [], context: [] });
  });

  it("drops the pending texts on /stop without named chat tasks, and keeps the texts sent after it", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", text: "/stop" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "3", text: "b" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.takeDropped().dropped.map((batch) => batch.text)).toEqual(["a"]);
    clock.now = 1100;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["b"]);
  });

  it("keeps the sender's waiting texts on a /stop that does not interrupt, and sends them after their debounce", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => null });

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.takeDropped()).toEqual({ dropped: [], context: [] });
    clock.now = 1000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["a"]);
  });

  it("drops the sender's held texts too on a /stop that interrupts, and hands them out as dropped", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });
    batcher.requeue(toBatch(ROUTE_MATCH, [message({ messageId: "5", text: "held" })], 0), 5000);

    batcher.push(message({ messageId: "6", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.takeDropped().dropped.map((batch) => batch.text)).toEqual(["held"]);
    clock.now = 5000;
    expect(batcher.flush()).toEqual([]);
  });

  it("does not join a text to the waiting texts of another recipient, in either direction", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);
    const pane = { kind: "pane" as const, paneId: "%9" };

    batcher.push(message({ messageId: "1", text: "a", recipient: pane }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", text: "b" }), ROUTE_MATCH);
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["a"]);
    clock.now = 1000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["b"]);

    batcher.push(message({ messageId: "3", text: "c" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "4", text: "d", recipient: pane }), ROUTE_MATCH);
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["c"]);
    clock.now = 2000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["d"]);
  });

  it("keeps other commands after the sender's pending texts when named chat tasks are on", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, slashKeepsOrder: () => true });

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    clock.now = 100;
    batcher.push(message({ messageId: "2", text: "/session current" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["a", "/session current"]);
  });

  it("does not hold an urgent command behind the sender's held texts", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);
    batcher.requeue(toBatch(ROUTE_MATCH, [message({ messageId: "5", text: "held" })], 0), 5000);

    batcher.push(message({ messageId: "6", text: "/approve" }), ROUTE_MATCH);
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/approve"]);
    clock.now = 5000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["held"]);
  });

  it("recognizes /approve and /deny, with an optional bot name, and a /stop only when it interrupts", () => {
    expect(isUrgentCommand("/approve b", false)).toBe(true);
    expect(isUrgentCommand(" /DENY ", false)).toBe(true);
    expect(isUrgentCommand("/stop", true)).toBe(true);
    expect(isUrgentCommand(" /STOP ", true)).toBe(true);
    expect(isUrgentCommand("/stop@my_bot", true)).toBe(true);
    expect(isUrgentCommand("/stop", false)).toBe(false);
    expect(isUrgentCommand("/stopnow", true)).toBe(false);
    expect(isUrgentCommand("please /stop", true)).toBe(false);
    expect(isUrgentCommand("/status", true)).toBe(false);
  });

  it("holds a /stop that does not interrupt behind the sender's pending texts, as any other command", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({
      debounceMs: 1000,
      now: () => clock.now,
      slashKeepsOrder: () => true,
      stopInterrupts: () => null,
    });

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    clock.now = 100;
    batcher.push(message({ messageId: "2", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["a", "/stop"]);
  });

  it("drops the pending texts of the recipient the /stop goes to, and keeps those of another recipient", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({
      debounceMs: 1000,
      now: () => clock.now,
      stopInterrupts: () => ({ recipient: { kind: "pane", paneId: "%7" } }),
    });

    batcher.push(message({ messageId: "1", text: "a", recipient: { kind: "pane", paneId: "%9" } }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.takeDropped()).toEqual({ dropped: [], context: [] });
    clock.now = 1000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["a"]);
  });

  it("on a queued /stop that comes back after a failed attempt, drops the older texts of its sender and keeps the newer", () => {
    const clock = { now: 0 };
    const PANE = { kind: "pane", paneId: "%7" } as const;
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({ recipient: PANE }) });

    batcher.push(message({ messageId: "1", row: 1, text: "older", recipient: PANE }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", row: 2, senderId: "43", sender: "bob", text: "bob's", recipient: PANE }), ROUTE_MATCH);
    batcher.push(message({ messageId: "4", row: 4, text: "newer", recipient: PANE }), ROUTE_MATCH);
    batcher.push(message({ messageId: "3", row: 3, text: "/stop", recipient: PANE }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.takeDropped()).toEqual({ dropped: [toBatch(ROUTE_MATCH, [message({ messageId: "1", row: 1, text: "older", recipient: PANE })], 0)], context: [] });
    clock.now = 1000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["newer", "bob's"]);
  });

  it("on a queued /stop from its first attempt, drops only the texts of its sender with a lower row", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });

    batcher.push(message({ messageId: "1", row: 1, text: "older" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "3", row: 3, text: "newer" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", row: 2, text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.takeDropped().dropped.map((batch) => batch.text)).toEqual(["older"]);
    clock.now = 1000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["newer"]);
  });

  it("on a queued /stop, drops the older texts that a command holds back, and keeps the command", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({
      debounceMs: 1000,
      now: () => clock.now,
      slashKeepsOrder: () => true,
      stopInterrupts: (stopMessage) => (stopMessage.text === "/stop" ? {} : null),
    });

    batcher.push(message({ messageId: "1", row: 1, text: "older" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", row: 2, text: "/session b" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "3", row: 3, text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/session b", "/stop"]);
    expect(batcher.takeDropped().dropped.map((batch) => batch.text)).toEqual(["older"]);
  });

  it("on a queued /stop, drops the older texts of a put-back injection and puts back the newer ones as a batch of their own", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });
    const context = message({ messageId: "7", row: 1, senderId: "43", sender: "bob", text: "context" });
    const older = message({ messageId: "8", row: 2, text: "older" });
    const newer = message({ messageId: "10", row: 4, text: "newer" });
    const decided: Injection = { text: "context / older / newer", messages: [context, older, newer], own: [older, newer] };
    batcher.requeue({ match: ROUTE_MATCH, messages: [context, older, newer], text: decided.text, attempts: 1, decided }, 5000);

    batcher.push(message({ messageId: "9", row: 3, text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.waiting).toBe(3);
    const { dropped, context: back } = batcher.takeDropped();
    expect(dropped.map((batch) => batch.messages.map((item) => item.messageId))).toEqual([["8"]]);
    expect(back.map((batch) => batch.messages.map((item) => item.messageId))).toEqual([["7"]]);
    expect(batcher.waiting).toBe(1);
    clock.now = 5000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["newer"]);
  });

  it("counts the batches a /stop dropped until they are taken", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });

    batcher.push(message({ messageId: "1", text: "a" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "2", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.waiting).toBe(1);
    batcher.takeDropped();
    expect(batcher.waiting).toBe(0);
  });

  it("keeps a held command when a /stop interrupts, and releases the command after the stop", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });
    batcher.requeue(toBatch(ROUTE_MATCH, [message({ messageId: "5", text: "/session switch b" })], 0), 5000);

    batcher.push(message({ messageId: "6", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    expect(batcher.takeDropped()).toEqual({ dropped: [], context: [] });
    clock.now = 5000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/session switch b"]);
  });

  it("on /stop drops only the sender's texts of a put-back injection, and hands the other senders' context back", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });
    const context = message({ messageId: "7", senderId: "43", sender: "bob", text: "context" });
    const mention = message({ messageId: "8", text: "@bot status" });
    const decided: Injection = { text: "context / @bot status", messages: [context, mention], own: [mention] };
    batcher.requeue({ match: ROUTE_MATCH, messages: [context, mention], text: decided.text, attempts: 1, decided }, 5000);

    batcher.push(message({ messageId: "9", text: "/stop" }), ROUTE_MATCH);

    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);
    const { dropped, context: back } = batcher.takeDropped();
    expect(dropped.map((batch) => batch.messages.map((item) => item.messageId))).toEqual([["8"]]);
    expect(back.map((batch) => batch.messages.map((item) => item.messageId))).toEqual([["7"]]);
    clock.now = 5000;
    expect(batcher.flush()).toEqual([]);
  });

  it("reads a stored recipient only when it names a task or a pane completely", () => {
    const task = { kind: "task", name: "a", paneId: "%9", server: "1:1" };

    expect(parseRouteRecipient(task)).toEqual(task);
    expect(parseRouteRecipient({ kind: "pane", paneId: "%7" })).toEqual({ kind: "pane", paneId: "%7" });
    expect(parseRouteRecipient({ kind: "task", name: "a", paneId: "%9" })).toBeUndefined();
    expect(parseRouteRecipient({ kind: "pane" })).toBeUndefined();
    expect(parseRouteRecipient("%7")).toBeUndefined();
    expect(parseRouteRecipient(null)).toBeUndefined();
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

  it("accepts a forgotten message id again at once, so a message whose injection failed is retried", () => {
    const clock = { now: 0 };
    const batcher = batcherAt(clock);
    const retried = message({ messageId: "78", text: "hi" });

    expect(batcher.push(retried, ROUTE_MATCH)).toBe(true);
    expect(batcher.push(retried, ROUTE_MATCH)).toBe(false);
    batcher.forget(retried);
    expect(batcher.push(retried, ROUTE_MATCH)).toBe(true);
  });

  it("sends the texts of a thread route and a chat route of one chat to their own panes", () => {
    const routes = parseReplyRoutes([
      { ...TELEGRAM_ROUTE, thread: "5", target: { pane: "%1" } },
      { ...TELEGRAM_ROUTE, target: { pane: "%2" } },
    ]);
    const clock = { now: 0 };
    const batcher = batcherAt(clock);
    const inTopic = message({ messageId: "1", thread: "5", text: "run tests" });
    const outside = message({ messageId: "2", text: "status" });

    batcher.push(inTopic, resolveRoute(inTopic, routes, () => undefined)!);
    batcher.push(outside, resolveRoute(outside, routes, () => undefined)!);
    clock.now = 1000;

    expect(batcher.flush().map((batch) => [batch.match.paneId, batch.text])).toEqual([
      ["%1", "run tests"],
      ["%2", "status"],
    ]);
  });

  it("drops a queued text with a lower row than a /stop when it comes back after the /stop, and keeps a newer text", () => {
    const clock = { now: 0 };
    const PANE = { kind: "pane" as const, paneId: "%7" };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({ recipient: PANE }) });

    batcher.push(message({ messageId: "2", row: 2, text: "/stop", recipient: PANE }), ROUTE_MATCH);
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);

    // A text accepted before the /stop failed its injection, and the queue gives it back after the /stop.
    batcher.push(message({ messageId: "1", row: 1, text: "older", recipient: PANE }), ROUTE_MATCH);
    batcher.push(message({ messageId: "3", row: 3, text: "newer", recipient: PANE }), ROUTE_MATCH);

    clock.now = 1000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["newer"]);
    expect(batcher.takeDropped().dropped.map((batch) => batch.text)).toEqual(["older"]);
  });

  it("drops a text without a row that was accepted before a /stop, when its failed delivery is put back after the /stop", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });

    batcher.push(message({ messageId: "1", text: "older" }), ROUTE_MATCH);
    clock.now = 1000;
    const [delivering] = batcher.flush();
    expect(delivering.text).toBe("older");

    // The text is being injected when the /stop and a newer text arrive, so it is not waiting for the /stop.
    batcher.push(message({ messageId: "2", text: "/stop" }), ROUTE_MATCH);
    batcher.push(message({ messageId: "3", text: "newer" }), ROUTE_MATCH);
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["/stop"]);

    batcher.requeue(delivering, 5000);
    clock.now = 5000;
    expect(batcher.flush().map((batch) => batch.text)).toEqual(["newer"]);
    expect(batcher.takeDropped().dropped.map((batch) => batch.text)).toEqual(["older"]);
  });

  it("keeps the /stop marks of at most 256 senders, so the oldest mark no longer drops a text", () => {
    const clock = { now: 0 };
    const batcher = new InboundBatcher({ debounceMs: 1000, now: () => clock.now, stopInterrupts: () => ({}) });

    batcher.push(message({ messageId: "0", senderId: "u0", sender: "u0", text: "older" }), ROUTE_MATCH);
    clock.now = 1000;
    const [delivering] = batcher.flush();

    batcher.push(message({ messageId: "s0", senderId: "u0", sender: "u0", text: "/stop" }), ROUTE_MATCH);
    for (let index = 1; index <= 256; index++) {
      batcher.push(message({ messageId: `s${index}`, senderId: `u${index}`, sender: `u${index}`, text: "/stop" }), ROUTE_MATCH);
    }

    batcher.requeue(delivering, 5000);
    clock.now = 5000;
    expect(batcher.takeDropped().dropped).toEqual([]);
    expect(batcher.flush().map((batch) => batch.text)).toContain("older");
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

    expect(texts(activation.consider(MATCH, [from("alice", "43", "hi")]))).toEqual([]);
    expect(texts(activation.consider(MATCH, [from("bob", "44", "deploy?")]))).toEqual([]);
    expect(texts(activation.consider(MATCH, [from("carol", "45", "@omc_bot status")]))).toEqual([
      "[Chat messages since your last reply - for context] alice: hi | bob: deploy? " +
        "[Current message - respond to this] carol: @omc_bot status",
    ]);
    expect(texts(activation.consider(MATCH, [from("dave", "46", "thanks")]))).toEqual([]);
  });

  it("treats a reply to a message of the bot as a mention", () => {
    const activation = new ChatActivation();
    const reply = { ...from("erin", "47", "yes"), replyToBot: true };

    expect(texts(activation.consider(MATCH, [reply]))).toEqual(["[Current message - respond to this] erin: yes"]);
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

    const [text] = texts(activation.consider(matchWide, [from("carol", "45", "@omc_bot status")]));

    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text.endsWith("[Current message - respond to this] carol: @omc_bot status")).toBe(true);
    expect(text).toContain("u59: ");
    expect(text).not.toContain("u0: ");
  });

  it("changes the activation only when the owner (first allowFrom id) asks, and never injects the command", () => {
    const activation = new ChatActivation();
    const mentionOnly = { ...MATCH, route: { ...ROUTE, activation: "mention" as const } };

    expect(texts(activation.consider(mentionOnly, [from("bob", "43", "/activation always")]))).toEqual([]);
    expect(texts(activation.consider(mentionOnly, [from("bob", "43", "hi")]))).toEqual([]);

    expect(texts(activation.consider(mentionOnly, [from("alice", "42", "/activation always")]))).toEqual([]);
    expect(texts(activation.consider(mentionOnly, [from("bob", "43", "hi")]))).toEqual(["hi"]);
  });

  it("clears the context after an injection, so the next mention carries only what came after it", () => {
    const activation = new ChatActivation();

    activation.consider(MATCH, [from("alice", "43", "hi")]);
    activation.consider(MATCH, [from("carol", "45", "@omc_bot first")]);

    expect(texts(activation.consider(MATCH, [from("carol", "45", "@omc_bot second")]))).toEqual([
      "[Current message - respond to this] carol: @omc_bot second",
    ]);
  });

  it("keeps the history and the /activation of one route away from the other route of the same chat", () => {
    const routes = parseReplyRoutes([
      { ...TELEGRAM_ROUTE, chat: "-100", thread: "5", target: { pane: "%1" }, activation: "mention", mentionPatterns: ["@omc_bot"] },
      { ...TELEGRAM_ROUTE, chat: "-100", target: { pane: "%2" }, activation: "mention", mentionPatterns: ["@omc_bot"] },
    ]);
    const inTopic = (text: string, messageId: string) => message({ chat: "-100", thread: "5", messageId, text });
    const outside = (text: string, messageId: string) => message({ chat: "-100", messageId, text });
    const topicMatch = resolveRoute(inTopic("", "0"), routes, () => undefined)!;
    const generalMatch = resolveRoute(outside("", "0"), routes, () => undefined)!;
    const activation = new ChatActivation();

    expect(texts(activation.consider(topicMatch, [inTopic("context in topic", "1")]))).toEqual([]);
    expect(texts(activation.consider(topicMatch, [inTopic("/activation always", "2")]))).toEqual([]);
    expect(texts(activation.consider(generalMatch, [outside("no mention", "3")]))).toEqual([]);
    expect(texts(activation.consider(generalMatch, [outside("@omc_bot status", "4")]))).toEqual([
      "[Chat messages since your last reply - for context] alice: no mention " +
        "[Current message - respond to this] alice: @omc_bot status",
    ]);
    expect(texts(activation.consider(topicMatch, [inTopic("plain", "5")]))).toEqual(["plain"]);
  });

  it("fits a long always-mode batch to maxInjectChars with a few encode calls", () => {
    const activation = new ChatActivation();
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, chat: "-100" }]);
    const encode = vi.fn((text: string) => text);

    const [text] = texts(activation.consider({ route, key: "telegram:-100", paneId: "%7" }, [from("alice", "42", "a".repeat(200_000))], encode));

    expect(text).toBe("a".repeat(4000));
    expect(encode.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it("does not cut a surrogate pair at maxInjectChars", () => {
    const activation = new ChatActivation();
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, chat: "-100", maxInjectChars: 4000 }]);

    const [text] = texts(activation.consider({ route, key: "telegram:-100", paneId: "%7" }, [from("alice", "42", `${"a".repeat(3999)}\u{1F600} tail`)]));

    expect(text).toBe("a".repeat(3999));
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
    const [text] = texts(activation.consider(narrow, [from("carol", "45", `@omc_bot ${"m".repeat(80)} END`)], encode));

    expect(encode(text).length).toBeLessThanOrEqual(200);
    expect(text.endsWith(" END")).toBe(true);
  });

  it("carries the rows of the context and the mention in the injection that types them", () => {
    const activation = new ChatActivation();
    const context = { ...from("alice", "43", "hi"), row: 21 };
    const mention = { ...from("carol", "45", "@omc_bot status"), row: 22 };

    expect(activation.consider(MATCH, [context])).toEqual({ injections: [], released: [] });
    const considered = activation.consider(MATCH, [mention]);

    expect(considered.released).toEqual([]);
    expect(considered.injections).toHaveLength(1);
    expect(considered.injections[0].messages.map((item) => item.row)).toEqual([21, 22]);
  });

  it("releases the context the history limit drops, so its row is not held forever", () => {
    const activation = new ChatActivation();
    const [route] = parseReplyRoutes([
      { ...TELEGRAM_ROUTE, chat: "-100", activation: "mention", mentionPatterns: ["@omc_bot"], historyLimit: 2 },
    ]);
    const limited = { route, key: "telegram:-100", paneId: "%7" };
    const row = (id: number) => ({ ...from(`u${id}`, `${id}`, "x"), row: id });

    expect(activation.consider(limited, [row(1), row(2)]).released).toEqual([]);
    expect(activation.consider(limited, [row(3)]).released.map((item) => item.row)).toEqual([1]);
  });

  it("puts back another sender's context ahead of the history, and releases what the history limit drops", () => {
    const activation = new ChatActivation();
    const [route] = parseReplyRoutes([
      { ...TELEGRAM_ROUTE, chat: "-100", activation: "mention", mentionPatterns: ["@omc_bot"], historyLimit: 2 },
    ]);
    const limited = { route, key: "telegram:-100", paneId: "%7" };
    const row = (id: number) => ({ ...from(`u${id}`, `${id}`, "x"), row: id });

    expect(activation.consider(limited, [row(1)]).released).toEqual([]);
    expect(activation.restore(limited, [row(2), row(3)]).map((item) => item.row)).toEqual([2]);
    const [text] = texts(activation.consider(limited, [{ ...from("m", "9", "@omc_bot go"), mentionsBot: true }]));
    expect(text).toContain("u3: x");
    expect(text).toContain("u1: x");
    expect(text).not.toContain("u2: x");
  });

  it("releases a command at once, with its row", () => {
    const activation = new ChatActivation();
    const command = { ...from("alice", "42", "/activation always"), row: 31 };

    expect(activation.consider(MATCH, [command])).toEqual({ injections: [], released: [command] });
  });

  it("releases every message of an always-mode batch that types no text", () => {
    const activation = new ChatActivation();
    const [route] = parseReplyRoutes([{ ...TELEGRAM_ROUTE, chat: "-100", maxInjectChars: 4000 }]);
    const empty = [{ ...from("alice", "42", ""), row: 41 }];

    expect(activation.consider({ route, key: "telegram:-100", paneId: "%7" }, empty)).toEqual({ injections: [], released: empty });
  });
});

describe("parseReplyRoutes for slack-bot", () => {
  it("refuses a slack-bot route in mention mode without mentionPatterns", () => {
    expect(() =>
      parseReplyRoutes([{ platform: "slack-bot", chat: "C1", target: { pane: "%7" }, allowFrom: ["U1"] }]),
    ).toThrow(/needs mentionPatterns/);
  });
});
