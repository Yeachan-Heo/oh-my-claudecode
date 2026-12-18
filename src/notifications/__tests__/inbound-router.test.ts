import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseReplyRoutes, resolveRoute, type InboundMessage } from "../inbound-router.js";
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
