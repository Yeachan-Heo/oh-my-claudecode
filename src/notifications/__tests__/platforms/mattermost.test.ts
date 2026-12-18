import { describe, expect, it, vi } from "vitest";
import {
  mattermostReconnectDelayMs,
  mattermostSettings,
  parseChannelPrompts,
  runMattermostInbound,
  sendMattermost,
  type MattermostSettings,
} from "../../platforms/mattermost.js";
import { platformAdapter } from "../../platforms/registry.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";
import { startWsStub, type WsStub } from "../helpers/ws-stub.js";

const TOKEN = "tk_x";
const BOT = { id: "bot1", username: "hermes" };
const CHANNEL = "c-main";

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "done",
  timestamp: "2026-12-18T00:00:00.000Z",
};

const env = {
  OMC_MATTERMOST_URL: "https://mm.example/",
  OMC_MATTERMOST_TOKEN: TOKEN,
  OMC_MATTERMOST_CHANNEL: "c-notify",
};

function postedEvent(options: {
  id: string;
  message: string;
  channelId?: string;
  userId?: string;
  channelType?: string;
  type?: string;
}): string {
  const post = {
    id: options.id,
    channel_id: options.channelId ?? CHANNEL,
    user_id: options.userId ?? "u-alice",
    message: options.message,
    root_id: "",
    type: options.type ?? "",
  };
  return JSON.stringify({
    event: "posted",
    data: { post: JSON.stringify(post), channel_type: options.channelType ?? "O", sender_name: "@alice" },
    broadcast: {},
    seq: 2,
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A stub that serves /api/v4/users/me for the token and acknowledges the authentication challenge. */
function startStub(): Promise<WsStub> {
  return startWsStub({
    onRequest(request, response) {
      const authorized = request.url === "/api/v4/users/me" && request.headers.authorization === `Bearer ${TOKEN}`;
      response.statusCode = authorized ? 200 : 401;
      response.setHeader("Content-Type", "application/json");
      response.end(authorized ? JSON.stringify({ id: BOT.id, username: BOT.username }) : "{}");
    },
    onMessage(connection, text) {
      const frame = JSON.parse(text) as { action?: string; seq?: number };
      if (frame.action === "authentication_challenge") {
        connection.send(JSON.stringify({ status: "OK", seq_reply: frame.seq }));
      }
    },
  });
}

function startRunner(stub: WsStub, settingsOverride: Partial<MattermostSettings> = {}) {
  const settings: MattermostSettings = {
    serverUrl: stub.url,
    token: TOKEN,
    channelId: CHANNEL,
    channelPrompts: new Map(),
    ...settingsOverride,
  };
  const controller = new AbortController();
  const received: InboundMessage[] = [];
  const logs: string[] = [];
  const delays: number[] = [];
  const done = runMattermostInbound({
    settings,
    onMessage: (message) => received.push(message),
    signal: controller.signal,
    log: (message) => logs.push(message),
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  return { controller, received, logs, delays, done };
}

describe("mattermost publish", () => {
  it("posts the message to the notification channel with the bearer token", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 201 }));
    const result = await sendMattermost(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "mattermost", success: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://mm.example/api/v4/posts");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body as string)).toEqual({ channel_id: "c-notify", message: "done" });
  });

  it("reports a missing channel without posting", async () => {
    const fetchImpl = vi.fn();
    const result = await sendMattermost(payload, { ...env, OMC_MATTERMOST_CHANNEL: "" }, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "mattermost", success: false, error: "OMC_MATTERMOST_CHANNEL is not set" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a failed post", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 403 }));
    const result = await sendMattermost(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(result.error).toContain("HTTP 403");
  });

  it("registers the adapter under its id", () => {
    expect(platformAdapter("mattermost")?.id).toBe("mattermost");
  });
});

describe("mattermost settings", () => {
  it("is not configured without a server URL and a token", () => {
    expect(mattermostSettings({})).toBeNull();
    expect(mattermostSettings({ OMC_MATTERMOST_URL: "https://mm.example" })).toBeNull();
  });

  it("strips trailing slashes from the server URL and reads the channel prompts", () => {
    const settings = mattermostSettings({
      OMC_MATTERMOST_URL: "https://mm.example//",
      OMC_MATTERMOST_TOKEN: TOKEN,
      OMC_MATTERMOST_CHANNEL_PROMPTS: JSON.stringify({ [CHANNEL]: "Be brief." }),
    });
    expect(settings?.serverUrl).toBe("https://mm.example");
    expect(settings?.channelPrompts.get(CHANNEL)).toBe("Be brief.");
  });

  it("rejects channel prompts that are not a JSON object of strings", () => {
    expect(() => parseChannelPrompts("{not json")).toThrow("not valid JSON");
    expect(() => parseChannelPrompts("[]")).toThrow("JSON object");
    expect(() => parseChannelPrompts('{"c-main": 3}')).toThrow("JSON object");
  });

  it("doubles the reconnect pause from 2 s and stays at 60 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 9].map(mattermostReconnectDelayMs)).toEqual([
      2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ]);
  });
});

describe("mattermost inbound", () => {
  it("delivers a channel post that mentions the bot, with the mention removed", async () => {
    const stub = await startStub();
    try {
      const run = startRunner(stub);
      await waitFor(() => (stub.connections[0]?.received.length ?? 0) >= 1);
      const auth = JSON.parse(stub.connections[0].received[0]) as { action: string; data: { token: string } };
      expect(auth).toMatchObject({ action: "authentication_challenge", data: { token: TOKEN } });
      stub.connections[0].send(postedEvent({ id: "p1", message: "@hermes ping" }));
      await waitFor(() => run.received.length === 1);
      expect(run.received[0]).toMatchObject({
        platform: "mattermost",
        chat: CHANNEL,
        senderId: "u-alice",
        sender: "alice",
        messageId: "p1",
        text: "ping",
        replyToBot: true,
      });
      run.controller.abort();
      await run.done;
    } finally {
      await stub.close();
    }
  });

  it("does not deliver a channel post without a mention", async () => {
    const stub = await startStub();
    try {
      const run = startRunner(stub);
      await waitFor(() => (stub.connections[0]?.received.length ?? 0) >= 1);
      stub.connections[0].send(postedEvent({ id: "p2", message: "ping without a mention" }));
      stub.connections[0].send(postedEvent({ id: "p3", message: "@hermes again" }));
      await waitFor(() => run.received.length === 1);
      expect(run.received.map((message) => message.messageId)).toEqual(["p3"]);
      run.controller.abort();
      await run.done;
    } finally {
      await stub.close();
    }
  });

  it("delivers a direct message without a mention", async () => {
    const stub = await startStub();
    try {
      const run = startRunner(stub);
      await waitFor(() => (stub.connections[0]?.received.length ?? 0) >= 1);
      stub.connections[0].send(postedEvent({ id: "p4", message: "hello", channelId: "d-1", channelType: "D" }));
      await waitFor(() => run.received.length === 1);
      expect(run.received[0]).toMatchObject({ chat: "d-1", messageId: "p4", text: "hello" });
      run.controller.abort();
      await run.done;
    } finally {
      await stub.close();
    }
  });

  it("ignores the bot's own posts and system posts", async () => {
    const stub = await startStub();
    try {
      const run = startRunner(stub);
      await waitFor(() => (stub.connections[0]?.received.length ?? 0) >= 1);
      stub.connections[0].send(postedEvent({ id: "p5", message: "@hermes echo", userId: BOT.id }));
      stub.connections[0].send(postedEvent({ id: "p6", message: "@hermes joined", type: "system_join_channel" }));
      stub.connections[0].send(postedEvent({ id: "p7", message: "@hermes real" }));
      await waitFor(() => run.received.length === 1);
      expect(run.received.map((message) => message.messageId)).toEqual(["p7"]);
      run.controller.abort();
      await run.done;
    } finally {
      await stub.close();
    }
  });

  it("appends the channel prompt to the text of that channel", async () => {
    const stub = await startStub();
    try {
      const run = startRunner(stub, { channelPrompts: new Map([[CHANNEL, "Answer  briefly.\n"]]) });
      await waitFor(() => (stub.connections[0]?.received.length ?? 0) >= 1);
      stub.connections[0].send(postedEvent({ id: "p8", message: "@hermes ping" }));
      await waitFor(() => run.received.length === 1);
      expect(run.received[0].text).toBe("[Channel instructions: Answer briefly.] ping");
      run.controller.abort();
      await run.done;
    } finally {
      await stub.close();
    }
  });

  it("reconnects after a dropped connection with the first 2 s pause", async () => {
    const stub = await startStub();
    try {
      const run = startRunner(stub);
      await waitFor(() => stub.connections.length === 1 && stub.connections[0].received.length >= 1);
      stub.connections[0].destroy();
      await waitFor(() => stub.connections.length === 2 && stub.connections[1].received.length >= 1);
      stub.connections[1].send(postedEvent({ id: "p9", message: "@hermes back" }));
      await waitFor(() => run.received.length === 1);
      expect(run.received[0].messageId).toBe("p9");
      expect(run.delays).toEqual([2000]);
      run.controller.abort();
      await run.done;
    } finally {
      await stub.close();
    }
  });

  it("stops at 401 after one log line and never connects", async () => {
    const stub = await startWsStub({
      onRequest(_request, response) {
        response.statusCode = 401;
        response.end("{}");
      },
    });
    try {
      const logs: string[] = [];
      await runMattermostInbound({
        settings: { serverUrl: stub.url, token: TOKEN, channelPrompts: new Map() },
        onMessage: () => {
          throw new Error("no message expected");
        },
        signal: new AbortController().signal,
        log: (message) => logs.push(message),
        sleep: async () => {
          throw new Error("a stopped subscription must not retry");
        },
      });
      expect(logs).toHaveLength(1);
      expect(stub.connections).toHaveLength(0);
    } finally {
      await stub.close();
    }
  });
});
