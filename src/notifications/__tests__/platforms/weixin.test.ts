import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWeixinAdapter, weixinStatePath } from "../../platforms/weixin.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";

const env = {
  OMC_WEIXIN_TOKEN: "ilink-token",
  OMC_WEIXIN_ALLOWED_USERS: "wx-user-1",
};

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "done",
  timestamp: "2026-12-18T00:00:00.000Z",
};

const BASE = "https://ilinkai.weixin.qq.com/";

const KEYS = ["HOME", "XDG_STATE_HOME"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key): [string, string | undefined] => [key, process.env[key]]));
  // The state root follows HOME and XDG_STATE_HOME at call time; both point into a throwaway directory under the home directory.
  home = mkdtempSync(join(homedir(), "omc-weixin-adapter-"));
  Object.assign(process.env, { HOME: home, XDG_STATE_HOME: join(home, "state") });
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

interface Call {
  url: string;
  init: RequestInit;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

/**
 * First getupdates returns one user text and one bot echo; the second long-poll waits until its signal aborts.
 * sendmessage answers with sendReply.
 */
function fakeFetch(calls: Call[], sendReply: unknown = { ret: 0 }) {
  let polls = 0;
  return vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === `${BASE}ilink/bot/getupdates`) {
      polls += 1;
      if (polls === 1) {
        return json({
          ret: 0,
          get_updates_buf: "buf-1",
          msgs: [
            {
              message_type: 1,
              from_user_id: "wx-user-1",
              message_id: 9001,
              context_token: "ctx-1",
              item_list: [{ type: 1, text_item: { text: "hello" } }],
            },
            {
              message_type: 2,
              from_user_id: "bot",
              message_id: 9002,
              item_list: [{ type: 1, text_item: { text: "echo" } }],
            },
          ],
        });
      }
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
      });
    }
    if (url === `${BASE}ilink/bot/sendmessage`) return json(sendReply);
    throw new Error(`unexpected request ${url}`);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  if (!check()) throw new Error("condition not reached");
}

describe("Weixin iLink adapter", () => {
  it("receives user text from getupdates with the bot token and keeps the sync cursor", async () => {
    const calls: Call[] = [];
    const adapter = createWeixinAdapter({ env, fetchImpl: fakeFetch(calls), sleep: async () => {} });
    const controller = new AbortController();
    const received: InboundMessage[] = [];
    const running = adapter.startInbound!((message) => received.push(message), controller.signal, () => {});

    await until(() => calls.length >= 2);
    controller.abort();
    await running;

    expect(received).toEqual([
      { platform: "weixin", chat: "wx-user-1", senderId: "wx-user-1", sender: "wx-user-1", messageId: "9001", text: "hello" },
    ]);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer ilink-token");
    expect(headers.AuthorizationType).toBe("ilink_bot_token");
    expect(headers["iLink-App-Id"]).toBe("bot");
    expect(headers["iLink-App-ClientVersion"]).toBe("132106");
    expect(headers["X-WECHAT-UIN"]).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(JSON.parse(String(calls[1].init.body)).get_updates_buf).toBe("buf-1");
  });

  it("sends the text to the allowed user with the context token of their last message, received by another instance", async () => {
    // The daemon receives the message and keeps the token in the state file; the hook process sends with a second instance.
    const receiving: Call[] = [];
    const daemon = createWeixinAdapter({ env, fetchImpl: fakeFetch(receiving), sleep: async () => {} });
    const controller = new AbortController();
    const running = daemon.startInbound!(() => {}, controller.signal, () => {});
    await until(() => receiving.length >= 2);
    controller.abort();
    await running;

    const sending: Call[] = [];
    const hook = createWeixinAdapter({ env, fetchImpl: fakeFetch(sending), sleep: async () => {} });
    expect(await hook.send(payload)).toEqual({ platform: "weixin", success: true });
    const sendCall = sending.find((call) => call.url.endsWith("/ilink/bot/sendmessage"));
    expect(sendCall).toBeDefined();
    const body = JSON.parse(String(sendCall?.init.body));
    expect(body.msg).toMatchObject({
      to_user_id: "wx-user-1",
      context_token: "ctx-1",
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: "done" } }],
    });
  });

  it("resumes getupdates from the saved cursor after a restart, in an owner-only state file", async () => {
    const first: Call[] = [];
    const firstAdapter = createWeixinAdapter({ env, fetchImpl: fakeFetch(first), sleep: async () => {} });
    const firstController = new AbortController();
    const firstRun = firstAdapter.startInbound!(() => {}, firstController.signal, () => {});
    await until(() => first.length >= 2);
    firstController.abort();
    await firstRun;
    expect(JSON.parse(readFileSync(weixinStatePath(), "utf-8")).cursor).toBe("buf-1");
    expect(statSync(weixinStatePath()).mode & 0o777).toBe(0o600);

    const second: Call[] = [];
    const restarted = createWeixinAdapter({ env, fetchImpl: fakeFetch(second), sleep: async () => {} });
    const secondController = new AbortController();
    const secondRun = restarted.startInbound!(() => {}, secondController.signal, () => {});
    await until(() => second.length >= 1);
    secondController.abort();
    await secondRun;
    expect(JSON.parse(String(second[0].init.body)).get_updates_buf).toBe("buf-1");
  });

  it("gives every recipient of one send the same deadline", async () => {
    const calls: Call[] = [];
    const adapter = createWeixinAdapter({
      env: { ...env, OMC_WEIXIN_ALLOWED_USERS: "wx-user-1,wx-user-2" },
      fetchImpl: fakeFetch(calls),
      sleep: async () => {},
    });
    expect(await adapter.send(payload)).toEqual({ platform: "weixin", success: true });
    const signals = calls.map((call) => call.init.signal);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
  });

  it("reports a non-zero ret from sendmessage as a failed send", async () => {
    const adapter = createWeixinAdapter({
      env,
      fetchImpl: fakeFetch([], { ret: -2, errmsg: "session expired" }),
      sleep: async () => {},
    });
    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
    expect(result.error).toContain("session expired");
  });

  it("does nothing without a bot token", async () => {
    const fetchImpl = vi.fn();
    const adapter = createWeixinAdapter({ env: {}, fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
    await adapter.startInbound!(() => {}, new AbortController().signal, () => {});
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
  });
});
