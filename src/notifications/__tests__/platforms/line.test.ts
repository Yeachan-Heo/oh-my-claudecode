import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import {
  LINE_WEBHOOK_PORT,
  lineAdapter,
  lineSettings,
  lineStatePath,
  runLineInbound,
  sendLine,
  splitForLine,
  verifyLineSignature,
  type LineInboundOptions,
} from "../../platforms/line.js";
import type { NotificationPayload } from "../../types.js";

const SECRET = "channel-secret";
const EXPIRED_TEXT = "That request has expired. Send your message again.";
const ALREADY_REPLIED_TEXT = "Already replied.";
const TOKEN = "tk_line";
const OWNER = "Uowner";

const env = {
  OMC_LINE_CHANNEL_ACCESS_TOKEN: TOKEN,
  OMC_LINE_CHANNEL_SECRET: SECRET,
  OMC_LINE_HOME_CHANNEL: "Uhome",
};

const answer: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "the answer",
  timestamp: "2026-12-18T00:00:00.000Z",
};

describe("sendLine matches a waiting message by its pane when its entry names no session", () => {
  function waitingEntries(now: number): string {
    const entry = (tmuxPaneId: string) => ({ to: "Uchat", tmuxPaneId, createdAt: now, updatedAt: now, state: "PENDING", buttonShown: false });
    return JSON.stringify({ entries: { "m-other-pane": entry("%2"), "m-this-pane": entry("%7") } });
  }

  it("marks the waiting message of the same pane READY and keeps another pane's message waiting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "line-pane-"));
    const stateFile = join(dir, "line-entries.json");
    const now = Date.now();
    writeFileSync(stateFile, waitingEntries(now));
    const { calls, fetchImpl } = fakeLine();
    const result = await sendLine({ ...answer, sessionId: "s-new", tmuxPaneId: "%7" }, env, fetchImpl, stateFile, () => now);
    const entries = JSON.parse(readFileSync(stateFile, "utf-8")).entries;
    expect(result).toEqual({ platform: "line", success: true });
    expect(entries["m-this-pane"]).toMatchObject({ state: "READY", answer: "the answer" });
    expect(entries["m-other-pane"].state).toBe("PENDING");
    expect(calls).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends a session-idle of a pane with no waiting message to the home channel and keeps both messages waiting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "line-pane-"));
    const stateFile = join(dir, "line-entries.json");
    const now = Date.now();
    writeFileSync(stateFile, waitingEntries(now));
    const { calls, fetchImpl } = fakeLine();
    const result = await sendLine({ ...answer, sessionId: "s-new", tmuxPaneId: "%9" }, env, fetchImpl, stateFile, () => now);
    const entries = JSON.parse(readFileSync(stateFile, "utf-8")).entries;
    expect(result).toEqual({ platform: "line", success: true });
    expect(calls.map((call) => call.body.to)).toEqual(["Uhome"]);
    expect(entries["m-this-pane"].state).toBe("PENDING");
    expect(entries["m-other-pane"].state).toBe("PENDING");
    rmSync(dir, { recursive: true, force: true });
  });
});

interface LineCall {
  path: string;
  body: Record<string, unknown>;
  authorization: string | undefined;
}

/** Stub of the LINE Messaging API: records each reply and push, answers 200. */
function fakeLine(): { calls: LineCall[]; fetchImpl: typeof fetch } {
  const calls: LineCall[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({
      path: new URL(String(url)).pathname,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      authorization: headers.Authorization,
    });
    return new Response("{}", { status: 200 });
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

function textOf(call: LineCall): string | undefined {
  const messages = call.body.messages as { type: string; text?: string }[];
  return messages[0]?.type === "text" ? messages[0].text : undefined;
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function signed(events: unknown[], secret = SECRET): { body: string; signature: string } {
  const body = JSON.stringify({ events });
  return { body, signature: createHmac("sha256", secret).update(body).digest("base64") };
}

function userMessage(id: string, replyToken: string, text = "hello") {
  return {
    type: "message",
    replyToken,
    source: { type: "user", userId: OWNER },
    message: { id, type: "text", text },
  };
}

function postback(id: string, replyToken: string, userId = OWNER) {
  return {
    type: "postback",
    replyToken,
    source: { type: "user", userId },
    postback: { data: `omc-line:${id}` },
  };
}

describe("LINE settings and helpers", () => {
  it("reads the switches and defaults the slow response threshold to 45 seconds", () => {
    const settings = lineSettings({ ...env, OMC_LINE_ALLOWED_GROUPS: "C1, R2 ,," });
    expect(settings.accessToken).toBe(TOKEN);
    expect(settings.channelSecret).toBe(SECRET);
    expect(settings.homeChannel).toBe("Uhome");
    expect(settings.allowedGroups).toEqual(["C1", "R2"]);
    expect(settings.slowResponseMs).toBe(45000);
  });

  it("reads the threshold in seconds, 0 disables it, and ignores a malformed value", () => {
    expect(lineSettings({ OMC_LINE_SLOW_RESPONSE_THRESHOLD: "3" }).slowResponseMs).toBe(3000);
    expect(lineSettings({ OMC_LINE_SLOW_RESPONSE_THRESHOLD: "0" }).slowResponseMs).toBe(0);
    expect(lineSettings({ OMC_LINE_SLOW_RESPONSE_THRESHOLD: "soon" }).slowResponseMs).toBe(45000);
  });

  it("verifies X-Line-Signature as base64 HMAC-SHA256 of the body", () => {
    const body = Buffer.from('{"events":[]}');
    const good = createHmac("sha256", SECRET).update(body).digest("base64");
    expect(verifyLineSignature(body, good, SECRET)).toBe(true);
    expect(verifyLineSignature(body, good, "other-secret")).toBe(false);
    expect(verifyLineSignature(body, "bad", SECRET)).toBe(false);
    expect(verifyLineSignature(body, undefined, SECRET)).toBe(false);
  });

  it("splits text into bubbles of at most 5000 characters, at most five", () => {
    expect(splitForLine("x".repeat(12000)).map((bubble) => bubble.text.length)).toEqual([5000, 5000, 2000]);
    const long = splitForLine("y".repeat(26000));
    expect(long).toHaveLength(5);
    expect(Array.from(long[4].text)).toHaveLength(5000);
    expect(long[4].text.endsWith("…")).toBe(true);
  });
});

describe("LINE webhook", () => {
  let dir: string;
  let controller: AbortController;
  let running: Promise<void> | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-line-"));
    controller = new AbortController();
    running = undefined;
  });

  afterEach(async () => {
    controller.abort();
    if (running) await running;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Starts the listener on a free loopback port; the LINE API is the fake from fakeLine. */
  async function start(overrides: Partial<LineInboundOptions> = {}) {
    const line = fakeLine();
    const received: InboundMessage[] = [];
    const stateFile = join(dir, "line-entries.json");
    let port = 0;
    running = runLineInbound({
      settings: { ...lineSettings(env), accessToken: TOKEN, channelSecret: SECRET, slowResponseMs: 60000, allowedGroups: ["C1"] },
      // The daemon accepts the message into a route of session s1, which is the session of the answer below.
      onMessage: (message) => {
        received.push(message);
        return { accepted: true, sessionId: "s1" };
      },
      signal: controller.signal,
      log: () => {},
      senderAllowed: (senderId) => senderId === OWNER,
      fetchImpl: line.fetchImpl,
      stateFile,
      port: 0,
      host: "127.0.0.1",
      tickMs: 5,
      onListening: (listening) => {
        port = listening;
      },
      ...overrides,
    });
    await until(() => port !== 0);
    const post = (events: unknown[], secret?: string) => {
      const { body, signature } = signed(events, secret);
      return fetch(`http://127.0.0.1:${port}/line/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Line-Signature": signature },
        body,
      });
    };
    return { line, received, stateFile, post, port };
  }

  it("injects a text message with a valid signature and answers 401 to a bad one", async () => {
    const { received, post } = await start();
    const good = await post([userMessage("m1", "rt1", "hello")]);
    expect(good.status).toBe(200);
    await until(() => received.length === 1);
    expect(received[0]).toEqual(expect.objectContaining({ platform: "line", chat: OWNER, senderId: OWNER, text: "hello", messageId: "m1" }));

    const bad = await post([userMessage("m2", "rt2")], "wrong-secret");
    expect(bad.status).toBe(401);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received).toHaveLength(1);
  });

  it("answers 401 to a request without X-Line-Signature and 404 to a GET", async () => {
    const { received, port } = await start();
    const { body } = signed([userMessage("m3", "rt3", "unsigned")]);
    const unsigned = await fetch(`http://127.0.0.1:${port}/line/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(unsigned.status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/line/webhook`)).status).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received).toHaveLength(0);
  });

  it("answers 400 to a signed body that is not JSON, and still delivers the next message", async () => {
    const { received, port, post } = await start();
    const body = "not json";
    const signature = createHmac("sha256", SECRET).update(body).digest("base64");
    const broken = await fetch(`http://127.0.0.1:${port}/line/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Line-Signature": signature },
      body,
    });
    expect(broken.status).toBe(400);
    expect((await post([userMessage("m4", "rt4", "after")])).status).toBe(200);
    await until(() => received.length === 1);
    expect(received[0].text).toBe("after");
  });

  it("accepts a group only when it is in OMC_LINE_ALLOWED_GROUPS", async () => {
    const { received, post } = await start();
    await post([{ type: "message", replyToken: "rt1", source: { type: "group", groupId: "C2", userId: OWNER }, message: { id: "g2", type: "text", text: "no" } }]);
    await post([{ type: "message", replyToken: "rt2", source: { type: "group", groupId: "C1", userId: OWNER }, message: { id: "g1", type: "text", text: "yes" } }]);
    await until(() => received.length === 1);
    expect(received[0]).toEqual(expect.objectContaining({ chat: "C1", text: "yes" }));
  });

  it("delivers a slow answer as a button, then the answer after the postback, and marks it DELIVERED", async () => {
    const { line, received, stateFile, post } = await start({
      settings: { ...lineSettings(env), accessToken: TOKEN, channelSecret: SECRET, slowResponseMs: 50, allowedGroups: [] },
    });
    await post([userMessage("m1", "rt1")]);
    await until(() => received.length === 1);
    await until(() => line.calls.some((call) => call.path === "/v2/bot/message/reply"));

    const button = line.calls[0];
    expect(button.body.replyToken).toBe("rt1");
    expect(button.authorization).toBe(`Bearer ${TOKEN}`);
    const [template] = button.body.messages as { type: string; template: { actions: { data: string }[] } }[];
    expect(template.type).toBe("template");
    expect(template.template.actions[0].data).toBe("omc-line:m1");

    const sent = await sendLine(answer, env, line.fetchImpl, stateFile);
    expect(sent).toEqual({ platform: "line", success: true });

    await post([postback("m1", "rt2")]);
    await until(() => line.calls.some((call) => textOf(call) === "the answer"));
    const reply = line.calls.find((call) => textOf(call) === "the answer");
    expect(reply?.body.replyToken).toBe("rt2");
    expect(JSON.parse(readFileSync(stateFile, "utf-8")).entries.m1.state).toBe("DELIVERED");
  });

  it("answers with the reply token before the threshold and never shows the button", async () => {
    const { line, received, stateFile, post } = await start();
    await post([userMessage("m3", "rt3")]);
    await until(() => received.length === 1);
    await sendLine(answer, env, line.fetchImpl, stateFile);
    await until(() => line.calls.some((call) => textOf(call) === "the answer"));
    expect(line.calls.some((call) => call.body.messages && (call.body.messages as { type: string }[])[0].type === "template")).toBe(false);
    expect(line.calls.find((call) => textOf(call) === "the answer")?.body.replyToken).toBe("rt3");
    expect(JSON.parse(readFileSync(stateFile, "utf-8")).entries.m3.state).toBe("DELIVERED");
  });

  it("pushes a shown-button answer that nobody tapped once the retention window closes", async () => {
    const t0 = 1_000_000;
    const { line, stateFile } = await start({ now: () => t0 + 2 * 60 * 60 * 1000 });
    writeFileSync(
      stateFile,
      JSON.stringify({ entries: { m7: { to: OWNER, createdAt: t0, updatedAt: t0, state: "READY", buttonShown: true, answer: "late answer" } } }),
    );
    await until(() => line.calls.some((call) => textOf(call) === "late answer"));
    const push = line.calls.find((call) => textOf(call) === "late answer");
    expect(push?.path).toBe("/v2/bot/message/push");
    expect(push?.body.to).toBe(OWNER);
    expect(JSON.parse(readFileSync(stateFile, "utf-8")).entries.m7.state).toBe("DELIVERED");
  });

  it("delivers a READY answer once when two Get answer taps arrive", async () => {
    const fake = fakeLine();
    let releaseReply: () => void = () => {};
    const replyHeld = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(init?.body).includes('"the answer"')) await replyHeld;
      return fake.fetchImpl(url, init);
    }) as typeof fetch;
    const { received, stateFile, post } = await start({ fetchImpl, tickMs: 60000 });
    await post([userMessage("m8", "rt8")]);
    await until(() => received.length === 1);
    await sendLine(answer, env, fake.fetchImpl, stateFile);
    await post([postback("m8", "rt9")]);
    await until(() => JSON.parse(readFileSync(stateFile, "utf-8")).entries.m8.state === "DELIVERING");
    await post([postback("m8", "rt10")]);
    await until(() => fake.calls.some((call) => call.body.replyToken === "rt10"));
    releaseReply();
    await until(() => JSON.parse(readFileSync(stateFile, "utf-8")).entries.m8.state === "DELIVERED");
    expect(fake.calls.filter((call) => textOf(call) === "the answer")).toHaveLength(1);
    expect(textOf(fake.calls.find((call) => call.body.replyToken === "rt10")!)).toBe(ALREADY_REPLIED_TEXT);
  });

  it("does not answer a postback from another chat", async () => {
    // Every sender passes the allow check here, so only the chat comparison can refuse the foreign postback.
    const { line, received, stateFile, post } = await start({ tickMs: 60000, senderAllowed: () => true });
    await post([userMessage("m4", "rt4")]);
    await until(() => received.length === 1);
    await sendLine(answer, env, line.fetchImpl, stateFile);
    await post([postback("m4", "rt5", "Uother")]);
    await until(() => line.calls.some((call) => call.body.replyToken === "rt5"));
    const reply = line.calls.find((call) => call.body.replyToken === "rt5");
    expect(reply?.path).toBe("/v2/bot/message/reply");
    expect(textOf(reply!)).toBe(EXPIRED_TEXT);
    expect(line.calls.some((call) => textOf(call) === "the answer")).toBe(false);
    expect(JSON.parse(readFileSync(stateFile, "utf-8")).entries.m4.state).toBe("READY");
  });

  it("does not answer a postback from a sender the allow check rejects, even in the same group", async () => {
    const { line, received, stateFile, post } = await start({ tickMs: 60000 });
    await post([{ type: "message", replyToken: "rt6", source: { type: "group", groupId: "C1", userId: OWNER }, message: { id: "g6", type: "text", text: "hi" } }]);
    await until(() => received.length === 1);
    await sendLine(answer, env, line.fetchImpl, stateFile);
    await post([{ type: "postback", replyToken: "rt7", source: { type: "group", groupId: "C1", userId: "Ustranger" }, postback: { data: "omc-line:g6" } }]);
    await until(() => line.calls.some((call) => call.body.replyToken === "rt7"));
    expect(textOf(line.calls.find((call) => call.body.replyToken === "rt7")!)).toBe(EXPIRED_TEXT);
    expect(line.calls.some((call) => textOf(call) === "the answer")).toBe(false);
    expect(JSON.parse(readFileSync(stateFile, "utf-8")).entries.g6.state).toBe("READY");
  });

  it("does not hand the answer of one session to a message routed to another, and answers the waiting session", async () => {
    const { line, stateFile, post } = await start({ onMessage: () => ({ accepted: true, sessionId: "sA" }) });
    await post([userMessage("mA", "rtA", "for session A")]);
    await until(() => existsSync(stateFile) && JSON.parse(readFileSync(stateFile, "utf-8")).entries.mA !== undefined);
    // Session B finishes first. It has no waiting message, so its notice goes home and leaves the entry of A alone.
    await sendLine({ ...answer, sessionId: "sB", message: "B is done" }, env, line.fetchImpl, stateFile);
    expect(line.calls).toHaveLength(1);
    expect(line.calls[0].body.to).toBe("Uhome");
    expect(textOf(line.calls[0])).toBe("B is done");
    expect(JSON.parse(readFileSync(stateFile, "utf-8")).entries.mA.state).toBe("PENDING");
    // Session A finishes: its answer goes to the waiting message, through its reply token.
    await sendLine({ ...answer, sessionId: "sA", message: "A is done" }, env, line.fetchImpl, stateFile);
    await until(() => line.calls.some((call) => textOf(call) === "A is done"));
    expect(line.calls.find((call) => textOf(call) === "A is done")?.body.replyToken).toBe("rtA");
    expect(JSON.parse(readFileSync(stateFile, "utf-8")).entries.mA.state).toBe("DELIVERED");
  });

  it("leaves no waiting entry for a message no route takes, so the next session notice goes home", async () => {
    const seen: string[] = [];
    const { line, stateFile, post } = await start({
      onMessage: (message) => {
        seen.push(message.messageId);
        return { accepted: false };
      },
    });
    await post([userMessage("mN", "rtN", "no route")]);
    await until(() => seen.length === 1);
    expect(existsSync(stateFile)).toBe(false);
    await sendLine(answer, env, line.fetchImpl, stateFile);
    expect(line.calls.map((call) => call.body.to)).toEqual(["Uhome"]);
  });
});

describe("sendLine", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-line-send-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports a missing access token without calling the API", async () => {
    const line = fakeLine();
    const result = await sendLine(answer, {}, line.fetchImpl, join(dir, "e.json"));
    expect(result).toEqual({ platform: "line", success: false, error: "OMC_LINE_CHANNEL_ACCESS_TOKEN is not set" });
    expect(line.calls).toHaveLength(0);
  });

  it("pushes to the home channel when no message is waiting", async () => {
    const line = fakeLine();
    const result = await sendLine(answer, env, line.fetchImpl, join(dir, "e.json"));
    expect(result).toEqual({ platform: "line", success: true });
    expect(line.calls).toHaveLength(1);
    expect(line.calls[0].path).toBe("/v2/bot/message/push");
    expect(line.calls[0].body.to).toBe("Uhome");
    expect(textOf(line.calls[0])).toBe("the answer");
  });

  it("sends a pairing notice home and leaves a waiting message pending", async () => {
    const line = fakeLine();
    const file = join(dir, "e.json");
    writeFileSync(file, JSON.stringify({ entries: { m9: { to: OWNER, createdAt: 1, state: "PENDING", buttonShown: false } } }));
    await sendLine({ ...answer, event: "ask-user-question" }, env, line.fetchImpl, file);
    expect(line.calls[0].body.to).toBe("Uhome");
    expect(JSON.parse(readFileSync(file, "utf-8")).entries.m9.state).toBe("PENDING");
  });

  it("pushes the answer to the waiting chat when the reply token is too old", async () => {
    const line = fakeLine();
    const file = join(dir, "e.json");
    const t0 = 1_000_000;
    writeFileSync(file, JSON.stringify({ entries: { m5: { to: OWNER, sessionId: "s1", createdAt: t0, state: "PENDING", buttonShown: false } } }));
    await sendLine(answer, env, line.fetchImpl, file, () => t0 + 60_000);
    expect(line.calls).toHaveLength(1);
    expect(line.calls[0].path).toBe("/v2/bot/message/push");
    expect(line.calls[0].body.to).toBe(OWNER);
    expect(JSON.parse(readFileSync(file, "utf-8")).entries.m5.state).toBe("DELIVERED");
  });

  it("marks the answer as being delivered before the Push, so the listener does not push it a second time", async () => {
    const line = fakeLine();
    const file = join(dir, "e.json");
    const t0 = 1_000_000;
    writeFileSync(file, JSON.stringify({ entries: { m6: { to: OWNER, sessionId: "s1", createdAt: t0, state: "PENDING", buttonShown: false } } }));
    const statesDuringPush: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/push")) statesDuringPush.push(JSON.parse(readFileSync(file, "utf-8")).entries.m6.state);
      return line.fetchImpl(url, init);
    }) as typeof fetch;
    await sendLine(answer, env, fetchImpl, file, () => t0 + 60_000);
    expect(statesDuringPush).toEqual(["DELIVERING"]);
    expect(JSON.parse(readFileSync(file, "utf-8")).entries.m6.state).toBe("DELIVERED");
  });

  it.each([false, true])("does not hand an answer to a waiting message older than the retention window (button shown: %s)", async (buttonShown) => {
    const line = fakeLine();
    const file = join(dir, "e.json");
    const t0 = 1_000_000;
    writeFileSync(file, JSON.stringify({ entries: { m10: { to: OWNER, sessionId: "s1", createdAt: t0, updatedAt: t0, state: "PENDING", buttonShown } } }));
    const result = await sendLine(answer, env, line.fetchImpl, file, () => t0 + 2 * 60 * 60 * 1000);
    expect(result).toEqual({ platform: "line", success: true });
    expect(line.calls).toHaveLength(1);
    expect(line.calls[0].path).toBe("/v2/bot/message/push");
    expect(line.calls[0].body.to).toBe("Uhome");
    expect(JSON.parse(readFileSync(file, "utf-8")).entries.m10.state).toBe("PENDING");
  });

  it("uses the default webhook port 8646", () => {
    expect(LINE_WEBHOOK_PORT).toBe(8646);
  });
});

describe("lineAdapter.startInbound", () => {
  const KEYS = ["HOME", "XDG_STATE_HOME", "OMC_LINE_CHANNEL_ACCESS_TOKEN", "OMC_LINE_CHANNEL_SECRET", "OMC_LINE_ALLOWED_USERS"];
  let saved: Record<string, string | undefined>;
  let home: string;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key): [string, string | undefined] => [key, process.env[key]]));
    // The state root follows HOME and XDG_STATE_HOME at call time; both point into a throwaway directory under the home directory.
    home = mkdtempSync(join(homedir(), "omc-line-adapter-"));
    Object.assign(process.env, {
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      OMC_LINE_CHANNEL_ACCESS_TOKEN: TOKEN,
      OMC_LINE_CHANNEL_SECRET: SECRET,
      OMC_LINE_ALLOWED_USERS: OWNER,
    });
  });

  afterEach(() => {
    for (const key of KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps a waiting message only from a sender on OMC_LINE_ALLOWED_USERS", async () => {
    const logs: string[] = [];
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const running = lineAdapter.startInbound!(
      (message) => {
        received.push(message);
        return { accepted: true, sessionId: "s1" };
      },
      controller.signal,
      (message) => logs.push(message),
    );
    try {
      await until(() => logs.some((message) => message.startsWith("LINE webhook listening")));
      const post = async (event: unknown) => {
        const { body, signature } = signed([event]);
        await fetch(`http://127.0.0.1:${LINE_WEBHOOK_PORT}/line/webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Line-Signature": signature },
          body,
        });
      };
      await post(userMessage("m-owner", "rt-owner"));
      await post({
        type: "message",
        replyToken: "rt-stranger",
        source: { type: "user", userId: "Ustranger" },
        message: { id: "m-stranger", type: "text", text: "hi" },
      });
      await until(() => received.length === 2);
      expect(Object.keys(JSON.parse(readFileSync(lineStatePath(), "utf-8")).entries)).toEqual(["m-owner"]);
    } finally {
      controller.abort();
      await running;
    }
  });
});
