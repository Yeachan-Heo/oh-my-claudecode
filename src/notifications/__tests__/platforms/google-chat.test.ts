import { generateKeyPairSync, createVerify } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  GOOGLE_CHAT_MAX_MESSAGE_CHARS,
  accessToken,
  googleChatSettings,
  parseChatEvent,
  runGoogleChatInbound,
  sendGoogleChat,
  signServiceAccountAssertion,
  splitForGoogleChat,
  type GoogleChatSettings,
} from "../../platforms/google-chat.js";
import { adapterMessageKey, decideAdapterMessage, recordAdapterMessage, senderAllowed, MessageDeduper } from "../../platforms/inbound.js";
import { lookupByMessageId, registerMessage } from "../../session-registry.js";
import type { NotificationPayload, ReplyRoute } from "../../types.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CHAT_URL = "https://chat.googleapis.com/v1/spaces/AAA/messages";
const PULL_URL = "https://pubsub.googleapis.com/v1/projects/p/subscriptions/s:pull";
const ACK_URL = "https://pubsub.googleapis.com/v1/projects/p/subscriptions/s:acknowledge";

function serviceAccountFile(): { file: string; publicKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const dir = mkdtempSync(join(tmpdir(), "gchat-"));
  const file = join(dir, "sa.json");
  writeFileSync(file, JSON.stringify({ client_email: "bot@p.iam.gserviceaccount.com", private_key: privateKey }));
  return { file, publicKey };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const env = (file: string) => ({
  OMC_GOOGLE_CHAT_SERVICE_ACCOUNT_FILE: file,
  OMC_GOOGLE_CHAT_SUBSCRIPTION: "projects/p/subscriptions/s",
  OMC_GOOGLE_CHAT_SPACE: "spaces/AAA",
});

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "x".repeat(5000),
  timestamp: "2026-12-18T00:00:00.000Z",
};

describe("google chat settings and splitting", () => {
  it("returns null until the service account file, subscription and space are set and well formed", () => {
    expect(googleChatSettings({})).toBeNull();
    expect(googleChatSettings({ ...env("/k.json"), OMC_GOOGLE_CHAT_SUBSCRIPTION: "subs/x" })).toBeNull();
    expect(googleChatSettings({ ...env("/k.json"), OMC_GOOGLE_CHAT_SPACE: "AAA" })).toBeNull();
    expect(googleChatSettings(env("/k.json"))).toEqual({
      serviceAccountFile: "/k.json",
      subscription: "projects/p/subscriptions/s",
      space: "spaces/AAA",
    });
  });

  it("splits text at 4000 characters without cutting a code point", () => {
    expect(GOOGLE_CHAT_MAX_MESSAGE_CHARS).toBe(4000);
    expect(splitForGoogleChat("x".repeat(5000))).toHaveLength(2);
    expect(splitForGoogleChat("é".repeat(4000) + "a")).toEqual(["é".repeat(4000), "a"]);
    expect(splitForGoogleChat("short")).toEqual(["short"]);
  });
});

describe("google chat service account assertion", () => {
  it("signs RS256 claims for the chat and pub/sub scopes that verify with the key", () => {
    const { file, publicKey } = serviceAccountFile();
    const key = JSON.parse(readFileSync(file, "utf-8")) as { client_email: string; private_key: string };
    const assertion = signServiceAccountAssertion(key, 1_800_000_000);
    const [header, claims, signature] = assertion.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const body = JSON.parse(Buffer.from(claims, "base64url").toString()) as Record<string, unknown>;
    expect(body).toMatchObject({
      iss: "bot@p.iam.gserviceaccount.com",
      aud: TOKEN_URL,
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });
    expect(String(body.scope).split(" ")).toEqual([
      "https://www.googleapis.com/auth/chat.bot",
      "https://www.googleapis.com/auth/pubsub",
    ]);
    const verifier = createVerify("RSA-SHA256").update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, Buffer.from(signature, "base64url"))).toBe(true);
  });
});

describe("google chat outbound", () => {
  it("exchanges the assertion once, posts each 4000-character part with the bearer token", async () => {
    const { file } = serviceAccountFile();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === TOKEN_URL) return json({ access_token: "ya29.test", expires_in: 3600 });
      return json({ name: "spaces/AAA/messages/M1" });
    });
    const result = await sendGoogleChat(payload, env(file), fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "google-chat", success: true, messageId: "spaces/AAA/messages/M1" });
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls.filter(([url]) => url === TOKEN_URL)).toHaveLength(1);
    const tokenBody = new URLSearchParams(String(calls[0][1].body));
    expect(tokenBody.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const posts = calls.filter(([url]) => url === CHAT_URL);
    expect(posts).toHaveLength(2);
    for (const [, init] of posts) {
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer ya29.test");
    }
    expect(JSON.parse(String(posts[0][1].body)).text).toHaveLength(4000);
  });

  it("reuses the cached token for the next send", async () => {
    const { file } = serviceAccountFile();
    const fetchImpl = vi.fn(async (url: string) =>
      url === TOKEN_URL ? json({ access_token: "ya29.cached", expires_in: 3600 }) : json({ name: "spaces/AAA/messages/M2" }),
    );
    await sendGoogleChat({ ...payload, message: "one" }, env(file), fetchImpl as unknown as typeof fetch);
    await sendGoogleChat({ ...payload, message: "two" }, env(file), fetchImpl as unknown as typeof fetch);
    const tokenCalls = (fetchImpl.mock.calls as unknown as [string][]).filter(([url]) => url === TOKEN_URL);
    expect(tokenCalls).toHaveLength(1);
  });

  it("bounds the token and publish requests with a timeout signal", async () => {
    const { file } = serviceAccountFile();
    const fetchImpl = vi.fn(async (url: string) =>
      url === TOKEN_URL ? json({ access_token: "ya29.timeout", expires_in: 3600 }) : json({ name: "spaces/AAA/messages/M4" }),
    );
    await sendGoogleChat({ ...payload, message: "one" }, env(file), fetchImpl as unknown as typeof fetch);
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(2);
    for (const [, init] of calls) expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("puts clarify choices on the last message as Card v2 buttons", async () => {
    const { file } = serviceAccountFile();
    const fetchImpl = vi.fn(async (url: string) =>
      url === TOKEN_URL ? json({ access_token: "ya29.card", expires_in: 3600 }) : json({ name: "spaces/AAA/messages/M3" }),
    );
    const question: NotificationPayload = {
      event: "ask-user-question",
      sessionId: "s1",
      message: "Pick one",
      timestamp: "2026-12-18T00:00:00.000Z",
      askUserQuestionPrompts: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
    };
    const result = await sendGoogleChat(question, env(file), fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(true);
    const posts = (fetchImpl.mock.calls as unknown as [string, RequestInit][]).filter(([url]) => url === CHAT_URL);
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0][1].body)) as { text: string; cardsV2: { card: { sections: { widgets: unknown[] }[] } }[] };
    expect(body.text).toBe("Pick one");
    const buttons = (body.cardsV2[0].card.sections[0].widgets[1] as { buttonList: { buttons: unknown[] } }).buttonList.buttons;
    expect(buttons).toEqual([
      { text: "A", onClick: { action: { function: "omc_choice", parameters: [{ key: "choice", value: "A" }] } } },
      { text: "B", onClick: { action: { function: "omc_choice", parameters: [{ key: "choice", value: "B" }] } } },
    ]);
  });

  it("offers choice buttons only for one single-choice question", async () => {
    const { file } = serviceAccountFile();
    const fetchImpl = vi.fn(async (url: string) =>
      url === TOKEN_URL ? json({ access_token: "ya29.multi", expires_in: 3600 }) : json({ name: "spaces/AAA/messages/M5" }),
    );
    const twoQuestions: NotificationPayload = {
      event: "ask-user-question",
      sessionId: "s1",
      message: "Two questions",
      timestamp: "2026-12-18T00:00:00.000Z",
      askUserQuestionPrompts: [
        { question: "First?", options: [{ label: "A" }, { label: "B" }] },
        { question: "Second?", options: [{ label: "C" }, { label: "D" }, { label: "E" }] },
      ],
    };
    const multiSelect: NotificationPayload = {
      ...twoQuestions,
      message: "Multi",
      askUserQuestionPrompts: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }], multiSelect: true }],
    };
    await sendGoogleChat(twoQuestions, env(file), fetchImpl as unknown as typeof fetch);
    await sendGoogleChat(multiSelect, env(file), fetchImpl as unknown as typeof fetch);
    const bodies = (fetchImpl.mock.calls as unknown as [string, RequestInit][])
      .filter(([url]) => url === CHAT_URL)
      .map(([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>);
    expect(bodies.map((body) => body.text)).toEqual(["Two questions", "Multi"]);
    for (const body of bodies) expect(body).not.toHaveProperty("cardsV2");
  });

  it("reports the first failed post and stops", async () => {
    const { file } = serviceAccountFile();
    const fetchImpl = vi.fn(async (url: string) =>
      url === TOKEN_URL ? json({ access_token: "ya29.fail", expires_in: 3600 }) : json({}, 500),
    );
    const result = await sendGoogleChat(payload, env(file), fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "google-chat", success: false, error: "google chat publish failed: HTTP 500" });
    expect((fetchImpl.mock.calls as unknown as [string][]).filter(([url]) => url === CHAT_URL)).toHaveLength(1);
  });

  it("reports a missing configuration without calling the network", async () => {
    const fetchImpl = vi.fn();
    const result = await sendGoogleChat(payload, {}, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not expose the access token in an error", async () => {
    const { file } = serviceAccountFile();
    const fetchImpl = vi.fn(async () => json({ error: "invalid_grant" }, 400));
    await expect(accessToken(file, fetchImpl as unknown as typeof fetch)).rejects.toThrow("token request failed: HTTP 400");
  });
});

describe("google chat event parsing", () => {
  const data = (event: unknown) => Buffer.from(JSON.stringify(event)).toString("base64");

  it("maps a space message to an inbound message with the sender email and the quoted message", () => {
    const message = parseChatEvent(
      data({
        type: "MESSAGE",
        space: { name: "spaces/AAA" },
        message: {
          name: "spaces/AAA/messages/M2",
          text: "@bot hi",
          argumentText: "hi",
          sender: { name: "users/1", email: "alice@example.com", displayName: "Alice" },
          thread: { name: "spaces/AAA/threads/T" },
          quotedMessageMetadata: { name: "spaces/AAA/messages/M1" },
        },
      }),
      "pub-1",
    );
    expect(message).toEqual({
      platform: "google-chat",
      chat: "spaces/AAA",
      thread: "spaces/AAA/threads/T",
      senderId: "alice@example.com",
      sender: "Alice",
      messageId: "pub-1",
      text: "hi",
      replyTo: "spaces/AAA/messages/M1",
    });
  });

  it("maps a choice card click to the text of the choice, replying to the card message", () => {
    const message = parseChatEvent(
      data({
        type: "CARD_CLICKED",
        space: { name: "spaces/AAA" },
        message: { name: "spaces/AAA/messages/M3" },
        user: { name: "users/1", email: "alice@example.com", displayName: "Alice" },
        action: { actionMethodName: "omc_choice", parameters: [{ key: "choice", value: "B" }] },
      }),
      "pub-2",
    );
    expect(message).toMatchObject({ senderId: "alice@example.com", text: "B", replyTo: "spaces/AAA/messages/M3", replyToBot: true });
  });

  it("ignores invalid JSON, other event types, other card functions and senders without an email", () => {
    expect(parseChatEvent("not json", "p")).toBeNull();
    expect(parseChatEvent(data({ type: "ADDED_TO_SPACE", space: { name: "spaces/AAA" } }), "p")).toBeNull();
    expect(
      parseChatEvent(
        data({ type: "CARD_CLICKED", space: { name: "spaces/AAA" }, message: { name: "m" }, user: { email: "a@b.c" }, action: { actionMethodName: "other", parameters: [] } }),
        "p",
      ),
    ).toBeNull();
    expect(
      parseChatEvent(data({ type: "MESSAGE", space: { name: "spaces/AAA" }, message: { name: "m", text: "hi", sender: { name: "users/1" } } }), "p"),
    ).toBeNull();
  });
});

describe("google chat inbound", () => {
  const settings: GoogleChatSettings = {
    serviceAccountFile: "",
    subscription: "projects/p/subscriptions/s",
    space: "spaces/AAA",
  };

  function pubsubMessage(ackId: string, messageId: string, email: string, text: string, publishedAt = new Date().toISOString()) {
    const data = Buffer.from(
      JSON.stringify({
        type: "MESSAGE",
        space: { name: "spaces/AAA" },
        message: { name: `spaces/AAA/messages/${messageId}`, text, sender: { name: "users/1", email, displayName: email } },
      }),
    ).toString("base64");
    return { ackId, message: { data, messageId, publishTime: publishedAt } };
  }

  it("delivers messages from every sender, acks them all, and only injects the listed sender", async () => {
    const { file } = serviceAccountFile();
    const controller = new AbortController();
    const delivered: { senderId: string; text: string }[] = [];
    const acked: string[][] = [];
    const pairingFile = join(mkdtempSync(join(tmpdir(), "gchat-pair-")), "allow.json");
    const inboundEnv = { ...env(file), OMC_GOOGLE_CHAT_ALLOWED_USERS: "alice@example.com" };
    const route: ReplyRoute = {
      platform: "google-chat",
      chat: "spaces/AAA",
      target: { pane: "%7" },
      scope: "chat",
      allowFrom: ["alice@example.com"],
      activation: "always",
      mentionPatterns: [],
      historyLimit: 50,
      maxInjectChars: 4000,
      visibleReplies: "auto",
    };
    const decisions: string[] = [];
    let pulls = 0;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === TOKEN_URL) return json({ access_token: "ya29.in", expires_in: 3600 });
      if (url === PULL_URL) {
        pulls++;
        if (pulls > 1) {
          controller.abort();
          return json({});
        }
        return json({
          receivedMessages: [pubsubMessage("ack-a", "pub-a", "alice@example.com", "continue"), pubsubMessage("ack-m", "pub-m", "mallory@example.com", "hi")],
        });
      }
      if (url === ACK_URL) {
        acked.push(JSON.parse(String(init?.body)).ackIds as string[]);
        return json({});
      }
      throw new Error(`unexpected ${url}`);
    });
    const deduper = new MessageDeduper();
    await runGoogleChatInbound({
      settings: { ...settings, serviceAccountFile: file },
      signal: controller.signal,
      log: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        delivered.push({ senderId: message.senderId, text: message.text });
        const decision = decideAdapterMessage(message, {
          routes: [route],
          allowed: (platform, senderId) => senderAllowed(platform, senderId, inboundEnv, pairingFile),
          firstSeen: (platform, messageId) => !deduper.has(adapterMessageKey(platform, messageId)),
          lookupReply: () => null,
          paneOfSession: () => undefined,
        });
        recordAdapterMessage(deduper, message, "handled");
        decisions.push(`${message.senderId}:${decision.action}`);
      },
    });
    expect(delivered).toEqual([
      { senderId: "alice@example.com", text: "continue" },
      { senderId: "mallory@example.com", text: "hi" },
    ]);
    expect(decisions).toEqual(["alice@example.com:route", "mallory@example.com:drop"]);
    expect(acked).toEqual([["ack-a", "ack-m"]]);
  });

  it("answers a thread reply with the session of the notification that started the thread, and not a message that starts a thread of its own", async () => {
    const { file } = serviceAccountFile();
    const root = mkdtempSync(join(tmpdir(), "gchat-thread-"));
    const previousRegistryDir = process.env.OMC_TEST_REGISTRY_DIR;
    process.env.OMC_TEST_REGISTRY_DIR = root;
    try {
      const fetchImpl = (async (url: string) => {
        if (url === TOKEN_URL) return json({ access_token: "ya29.thread", expires_in: 3600 });
        if (url === CHAT_URL) return json({ name: "spaces/AAA/messages/M1", thread: { name: "spaces/AAA/threads/T1" } });
        throw new Error(`unexpected ${url}`);
      }) as unknown as typeof fetch;
      const sent = await sendGoogleChat({ ...payload, message: "done" }, env(file), fetchImpl);
      expect(sent).toEqual({ platform: "google-chat", success: true, messageId: "spaces/AAA/messages/M1", threadId: "spaces/AAA/threads/T1" });
      registerMessage({
        platform: "google-chat",
        messageId: sent.messageId ?? "",
        threadId: sent.threadId,
        sessionId: "s1",
        tmuxPaneId: "%1",
        tmuxSessionName: "",
        event: "session-idle",
        createdAt: new Date().toISOString(),
      });
      const chatEvent = (messageName: string, thread: string): string =>
        Buffer.from(
          JSON.stringify({
            type: "MESSAGE",
            space: { name: "spaces/AAA" },
            user: { email: "alice@example.com" },
            message: { name: messageName, text: "continue", thread: { name: thread } },
          }),
        ).toString("base64");
      const context = {
        routes: [],
        allowed: () => true,
        firstSeen: () => true,
        lookupReply: (platform: string, messageId: string) => lookupByMessageId(platform, messageId),
        paneOfSession: () => undefined,
      };
      const inThread = parseChatEvent(chatEvent("spaces/AAA/messages/U1", "spaces/AAA/threads/T1"), "pubsub-thread");
      const ownThread = parseChatEvent(chatEvent("spaces/AAA/messages/U2", "spaces/AAA/threads/U2"), "pubsub-own");
      expect(decideAdapterMessage(inThread!, context)).toMatchObject({ action: "reply", mapping: { sessionId: "s1" } });
      expect(decideAdapterMessage(ownThread!, context)).toEqual({ action: "none" });
    } finally {
      if (previousRegistryDir === undefined) delete process.env.OMC_TEST_REGISTRY_DIR;
      else process.env.OMC_TEST_REGISTRY_DIR = previousRegistryDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops a message published over an hour ago, logs it, and still acknowledges it with a timeout", async () => {
    const { file } = serviceAccountFile();
    const controller = new AbortController();
    const delivered: string[] = [];
    const acked: string[][] = [];
    const ackSignals: (AbortSignal | undefined)[] = [];
    const log = vi.fn();
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    let pulls = 0;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === TOKEN_URL) return json({ access_token: "ya29.stale", expires_in: 3600 });
      if (url === PULL_URL) {
        pulls++;
        if (pulls > 1) {
          controller.abort();
          return json({});
        }
        return json({
          receivedMessages: [
            pubsubMessage("ack-old", "pub-old", "alice@example.com", "old", twoHoursAgo),
            pubsubMessage("ack-new", "pub-new", "alice@example.com", "new"),
          ],
        });
      }
      if (url === ACK_URL) {
        acked.push(JSON.parse(String(init?.body)).ackIds as string[]);
        ackSignals.push(init?.signal ?? undefined);
        return json({});
      }
      throw new Error(`unexpected ${url}`);
    });
    await runGoogleChatInbound({
      settings: { ...settings, serviceAccountFile: file },
      signal: controller.signal,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage: (message) => {
        delivered.push(message.messageId);
      },
    });
    expect(delivered).toEqual(["pub-new"]);
    expect(acked).toEqual([["ack-old", "ack-new"]]);
    expect(ackSignals[0]).toBeInstanceOf(AbortSignal);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("dropped message pub-old"));
  });

  it("keeps one abort listener while the loop waits between empty pulls, and an abort ends the wait at once", async () => {
    const { file } = serviceAccountFile();
    const controller = new AbortController();
    const log = vi.fn();
    let pulls = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === TOKEN_URL) return json({ access_token: "ya29.empty", expires_in: 3600 });
      if (url === PULL_URL) pulls++;
      return json({});
    });
    vi.useFakeTimers();
    try {
      const running = runGoogleChatInbound({
        settings: { ...settings, serviceAccountFile: file },
        signal: controller.signal,
        log,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        onMessage: () => {},
      });
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(3000);
      expect(pulls).toBeGreaterThanOrEqual(3);
      expect(getEventListeners(controller.signal, "abort").length).toBeLessThanOrEqual(1);
      controller.abort();
      // The pending wait must end on abort itself: the fake clock is not advanced again here.
      await running;
    } finally {
      vi.useRealTimers();
    }
    expect(log).not.toHaveBeenCalled();
  });

  it("stops at 401 after one log line and does not pull again", async () => {
    const { file } = serviceAccountFile();
    const controller = new AbortController();
    const log = vi.fn();
    const onMessage = vi.fn();
    const fetchImpl = vi.fn(async (url: string) => (url === TOKEN_URL ? json({ access_token: "ya29.401", expires_in: 3600 }) : json({}, 401)));
    await runGoogleChatInbound({
      settings: { ...settings, serviceAccountFile: file },
      signal: controller.signal,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      onMessage,
    });
    expect((fetchImpl.mock.calls as unknown as [string][]).filter(([url]) => url === PULL_URL)).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();
  });
});
