import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchNotifications } from "../../dispatcher.js";
import { getEnabledPlatforms } from "../../config.js";
import {
  adapterMessageKey,
  bindMessageToAdapter,
  decideAdapterMessage,
  MessageDeduper,
  recordAdapterMessage,
  senderAllowed,
  type AdapterInboundContext,
} from "../../platforms/inbound.js";
import { isAdapterActivated, platformSwitchName, registerPlatform } from "../../platforms/registry.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { ReplyRoute, NotificationPayload, NotificationConfig, NotificationResult } from "../../types.js";
import type { SessionMapping } from "../../session-registry.js";
import type { ScreenLockReading } from "../../../lib/presence.js";

const screen = vi.hoisted(() => ({ reading: { state: "unlocked" } as ScreenLockReading }));
vi.mock("../../../lib/presence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/presence.js")>()),
  readScreenLock: () => screen.reading,
}));

const payload: NotificationPayload = {
  event: "session-start",
  sessionId: "s1",
  message: "hello",
  timestamp: "2026-12-18T00:00:00.000Z",
};

function route(overrides: Partial<ReplyRoute> = {}): ReplyRoute {
  return {
    platform: "fake-chat",
    chat: "c1",
    target: { pane: "%7" },
    scope: "chat",
    allowFrom: ["u1"],
    activation: "always",
    mentionPatterns: [],
    historyLimit: 50,
    maxInjectChars: 4000,
    visibleReplies: "auto",
    ...overrides,
  };
}

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    platform: "fake-chat",
    chat: "c1",
    senderId: "u1",
    sender: "User One",
    messageId: "m1",
    text: "continue",
    ...overrides,
  };
}

function context(overrides: Partial<AdapterInboundContext> = {}): AdapterInboundContext {
  return {
    routes: [route()],
    allowed: () => true,
    firstSeen: () => true,
    lookupReply: () => null,
    paneOfSession: () => undefined,
    ...overrides,
  };
}

describe("chat adapter registry", () => {
  it("names the switch after the id", () => {
    expect(platformSwitchName("slack-bot")).toBe("OMC_SLACK_BOT");
    expect(platformSwitchName("ntfy")).toBe("OMC_NTFY");
  });

  it("is active only when the switch is 1 and the adapter is registered", () => {
    registerPlatform({ id: "fake-chat", send: async () => ({ platform: "fake-chat", success: true }) });
    expect(isAdapterActivated("fake-chat", { OMC_FAKE_CHAT: "1" })).toBe(true);
    expect(isAdapterActivated("fake-chat", { OMC_FAKE_CHAT: "0" })).toBe(false);
    expect(isAdapterActivated("fake-chat", {})).toBe(false);
    expect(isAdapterActivated("not-registered", { OMC_NOT_REGISTERED: "1" })).toBe(false);
  });
});

describe("dispatch to chat adapters", () => {
  const config: NotificationConfig = { enabled: true };
  let send: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    send = vi.fn(async () => ({ platform: "dispatch-fake", success: true }));
    registerPlatform({ id: "dispatch-fake", send: send as never });
  });

  afterEach(() => {
    delete process.env.OMC_DISPATCH_FAKE;
    delete process.env.OMC_DISPATCH_FAKE_HANDOFF_IDLE_SECONDS;
    delete process.env.OMC_DISPATCH_HANG;
    screen.reading = { state: "unlocked" };
  });

  it("calls send once when the switch is set", async () => {
    process.env.OMC_DISPATCH_FAKE = "1";
    const result = await dispatchNotifications(config, "session-start", payload);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual(expect.objectContaining({ message: "hello" }));
    expect(result.anySuccess).toBe(true);
  });

  it("sends only to the platforms the caller names", async () => {
    process.env.OMC_DISPATCH_FAKE = "1";
    await dispatchNotifications(config, "session-start", payload, undefined, new Set(["telegram"]));
    expect(send).not.toHaveBeenCalled();

    await dispatchNotifications(config, "session-start", payload, undefined, new Set(["dispatch-fake"]));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not call send without the switch", async () => {
    await dispatchNotifications(config, "session-start", payload);
    expect(send).not.toHaveBeenCalled();
  });

  it("holds the adapter while its handoff gate sees the screen unlocked, and sends once locked", async () => {
    process.env.OMC_DISPATCH_FAKE = "1";
    process.env.OMC_DISPATCH_FAKE_HANDOFF_IDLE_SECONDS = "60";
    screen.reading = { state: "unlocked" };
    await dispatchNotifications(config, "session-start", payload);
    expect(send).not.toHaveBeenCalled();

    screen.reading = { state: "locked" };
    await dispatchNotifications(config, "session-start", payload);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps the settled results when a hanging adapter reaches the dispatch deadline", async () => {
    registerPlatform({ id: "dispatch-hang", send: () => new Promise<NotificationResult>(() => {}) });
    process.env.OMC_DISPATCH_FAKE = "1";
    process.env.OMC_DISPATCH_HANG = "1";
    vi.useFakeTimers();
    try {
      const pending = dispatchNotifications(config, "session-start", payload);
      await vi.advanceTimersByTimeAsync(15_000);
      const result = await pending;
      expect(result.results).toEqual([
        { platform: "dispatch-fake", success: true },
        { platform: "dispatch-hang", success: false, error: "Dispatch timeout" },
      ]);
      expect(result.anySuccess).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a hanging chat send as unknown delivery at the dispatch deadline and keeps the settled results", async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const chatConfig: NotificationConfig = {
      ...config,
      discord: { enabled: true, webhookUrl: "https://discord.com/api/webhooks/1/token" },
    };
    process.env.OMC_DISPATCH_FAKE = "1";
    vi.useFakeTimers();
    try {
      const pending = dispatchNotifications(chatConfig, "session-start", payload);
      await vi.advanceTimersByTimeAsync(15_000);
      const result = await pending;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.results).toEqual([
        { platform: "discord", success: false, error: "Dispatch timeout", retry: { delivered: "unknown" } },
        { platform: "dispatch-fake", success: true },
      ]);
      expect(result.anySuccess).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("lists the adapter among the enabled platforms only with the switch", () => {
    expect(getEnabledPlatforms(config, "session-start")).not.toContain("dispatch-fake");
    process.env.OMC_DISPATCH_FAKE = "1";
    try {
      expect(getEnabledPlatforms(config, "session-start")).toContain("dispatch-fake");
    } finally {
      delete process.env.OMC_DISPATCH_FAKE;
    }
  });
});

describe("decideAdapterMessage", () => {
  it("drops a sender outside the gate", () => {
    const decision = decideAdapterMessage(message(), context({ allowed: () => false }));
    expect(decision).toEqual({ action: "drop", reason: "sender-not-allowed" });
  });

  it("drops an empty text", () => {
    expect(decideAdapterMessage(message({ text: "   " }), context())).toEqual({ action: "drop", reason: "empty-text" });
  });

  it("injects a redelivered message only after an earlier attempt did not fail", () => {
    const deduper = new MessageDeduper();
    const ctx = context({ firstSeen: (platform, id) => !deduper.has(adapterMessageKey(platform, id)) });
    expect(decideAdapterMessage(message(), ctx).action).toBe("route");
    recordAdapterMessage(deduper, message(), "failed");
    expect(decideAdapterMessage(message(), ctx).action).toBe("route");
    recordAdapterMessage(deduper, message(), "handled");
    expect(decideAdapterMessage(message(), ctx)).toEqual({ action: "drop", reason: "duplicate" });
  });

  it("answers a reply to a registered notification from its session mapping", () => {
    const mapping = { platform: "fake-chat", messageId: "n1", tmuxPaneId: "%3" } as SessionMapping;
    const decision = decideAdapterMessage(
      message({ replyTo: "n1" }),
      context({ lookupReply: (platform, id) => (platform === "fake-chat" && id === "n1" ? mapping : null) }),
    );
    expect(decision).toEqual({ action: "reply", mapping });
  });

  it("routes a chat message of a route to its pane", () => {
    const decision = decideAdapterMessage(message(), context({ paneOfSession: () => undefined }));
    expect(decision.action).toBe("route");
    if (decision.action === "route") {
      expect(decision.match.paneId).toBe("%7");
      expect(decision.match.key).toBe("route:0:fake-chat:c1:thread=:pane=%7|fake-chat:c1");
    }
  });

  it("does nothing when no route covers the message", () => {
    const decision = decideAdapterMessage(message({ chat: "other" }), context());
    expect(decision).toEqual({ action: "none" });
  });
});

describe("sender gate", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-gate-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("denies by default and allows a sender listed in the environment", () => {
    const file = join(dir, "missing.json");
    expect(senderAllowed("fake-chat", "u1", {}, file)).toBe(false);
    expect(senderAllowed("fake-chat", "u1", { OMC_FAKE_CHAT_ALLOWED_USERS: "u2, u1" }, file)).toBe(true);
  });

  it("compares IRC nicks without case, on both sides of the list", () => {
    const file = join(dir, "missing.json");
    expect(senderAllowed("irc", "Alice", { OMC_IRC_ALLOWED_USERS: "alice" }, file)).toBe(true);
    expect(senderAllowed("irc", "alice", { OMC_IRC_ALLOWED_USERS: "ALICE" }, file)).toBe(true);
    expect(senderAllowed("irc", "bob", { OMC_IRC_ALLOWED_USERS: "alice" }, file)).toBe(false);
  });

  it("allows a sender named in the pairing file and ignores a broken file", () => {
    const file = join(dir, "allow.json");
    writeFileSync(file, JSON.stringify({ senders: ["u9"] }));
    expect(senderAllowed("fake-chat", "u9", {}, file)).toBe(true);
    writeFileSync(file, "{not json");
    expect(senderAllowed("fake-chat", "u9", {}, file)).toBe(false);
  });
});

describe("bindMessageToAdapter", () => {
  it("gates a message under the adapter that received it, whatever platform the message names", () => {
    const env = { OMC_SPOOF_ALLOWED_USERS: "u1" };
    const allowed = (platform: string, senderId: string) =>
      senderAllowed(platform, senderId, env, "/nonexistent/allow.json");
    const spoofed = message({ platform: "spoof", senderId: "u1" });
    expect(decideAdapterMessage(bindMessageToAdapter(spoofed, "fake-chat"), context({ allowed }))).toEqual({
      action: "drop",
      reason: "sender-not-allowed",
    });
    expect(bindMessageToAdapter(spoofed, "fake-chat").platform).toBe("fake-chat");
  });
});

describe("MessageDeduper", () => {
  it("reports a remembered key inside the window and forgets it after", () => {
    let now = 0;
    const deduper = new MessageDeduper(1000, 10, () => now);
    expect(deduper.has("a")).toBe(false);
    deduper.remember("a");
    now = 500;
    expect(deduper.has("a")).toBe(true);
    now = 1500;
    expect(deduper.has("a")).toBe(false);
  });
});
