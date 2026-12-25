import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWecomAdapter,
  handleWecomCallback,
  splitUtf8,
  WECOM_TEXT_LIMIT_BYTES,
  WecomCrypto,
  wecomSettings,
} from "../../platforms/wecom.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";

const TOKEN = "callback-token";
const CORP_ID = "ww-corp";
/** A 43-character EncodingAESKey, as the WeCom console issues it. */
const AES_KEY = Buffer.alloc(32, 9).toString("base64").replace(/=+$/, "");

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "done",
  timestamp: "2026-12-18T00:00:00.000Z",
};

function signature(timestamp: string, nonce: string, encrypt: string): string {
  return createHash("sha1").update([TOKEN, timestamp, nonce, encrypt].sort().join("")).digest("hex");
}

/** Test-side encryption: the sender's half of the WeCom scheme (16 random bytes, length, message, receiveId). */
function encryptForTest(message: string, receiveId = CORP_ID): string {
  const key = Buffer.from(`${AES_KEY}=`, "base64");
  const body = Buffer.from(message, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length, 0);
  const raw = Buffer.concat([randomBytes(16), length, body, Buffer.from(receiveId, "utf8")]);
  const pad = 32 - (raw.length % 32);
  const padded = Buffer.concat([raw, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

function innerXml(fields: Record<string, string>): string {
  const body = Object.entries(fields)
    .map(([name, value]) => `<${name}><![CDATA[${value}]]></${name}>`)
    .join("");
  return `<xml>${body}</xml>`;
}

function callbackQuery(timestamp: string, nonce: string, encrypt: string, sig = signature(timestamp, nonce, encrypt)): URLSearchParams {
  return new URLSearchParams({ msg_signature: sig, timestamp, nonce, echostr: encrypt });
}

const crypto = new WecomCrypto(TOKEN, AES_KEY, CORP_ID);

describe("WeCom callback", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(1700000001_000));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a signed POST whose timestamp is more than five minutes old (the age limit alone)", () => {
    const encrypt = encryptForTest(innerXml({ FromUserName: "zhangsan", MsgType: "text", Content: "replay", MsgId: "9" }));
    const received: InboundMessage[] = [];
    const response = handleWecomCallback(
      {
        method: "POST",
        query: callbackQuery("1699999000", "n3", encrypt),
        body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
      },
      crypto,
      (message) => received.push(message),
      () => {},
    );
    expect(response.status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("answers the URL verification GET with the decrypted echostr", () => {
    const echo = encryptForTest("echo-me");
    const response = handleWecomCallback(
      { method: "GET", query: callbackQuery("1700000000", "n1", echo), body: "" },
      crypto,
      () => {},
      () => {},
    );
    expect(response).toEqual({ status: 200, body: "echo-me" });
  });

  it("rejects a signed POST whose timestamp is more than five minutes in the future", () => {
    const encrypt = encryptForTest(innerXml({ FromUserName: "zhangsan", MsgType: "text", Content: "later", MsgId: "10" }));
    const received: InboundMessage[] = [];
    const response = handleWecomCallback(
      {
        method: "POST",
        query: callbackQuery("1700000601", "n10", encrypt),
        body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
      },
      crypto,
      (message) => received.push(message),
      () => {},
    );
    expect(response.status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("a replayed signed POST carries the same message id, which the router's dedup drops", () => {
    const encrypt = encryptForTest(innerXml({ FromUserName: "zhangsan", MsgType: "text", Content: "once", MsgId: "21" }));
    const request = {
      method: "POST",
      query: callbackQuery("1700000001", "n21", encrypt),
      body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
    };
    const received: InboundMessage[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      handleWecomCallback(request, crypto, (message) => received.push(message), () => {});
    }
    expect(received.map((message) => message.messageId)).toEqual(["21", "21"]);
  });

  it("rejects a verification request whose signature does not match", () => {
    const echo = encryptForTest("echo-me");
    const response = handleWecomCallback(
      { method: "GET", query: callbackQuery("1700000000", "n1", echo, "forged"), body: "" },
      crypto,
      () => {},
      () => {},
    );
    expect(response.status).toBe(403);
  });

  it("delivers a text message from a signed POST as one inbound message", () => {
    const encrypt = encryptForTest(
      innerXml({
        ToUserName: CORP_ID,
        FromUserName: "zhangsan",
        CreateTime: "1700000000",
        MsgType: "text",
        Content: "hi there",
        MsgId: "555",
        AgentID: "1000002",
      }),
    );
    const received: InboundMessage[] = [];
    const response = handleWecomCallback(
      {
        method: "POST",
        query: callbackQuery("1700000001", "n2", encrypt),
        body: `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
      },
      crypto,
      (message) => received.push(message),
      () => {},
    );
    expect(response.status).toBe(200);
    expect(received).toEqual([
      { platform: "wecom", chat: "zhangsan", senderId: "zhangsan", sender: "zhangsan", messageId: "555", text: "hi there" },
    ]);
  });

  it("rejects a POST whose signature does not match the encrypted body", () => {
    const encrypt = encryptForTest(innerXml({ FromUserName: "zhangsan", MsgType: "text", Content: "x", MsgId: "1" }));
    const received: InboundMessage[] = [];
    const response = handleWecomCallback(
      {
        method: "POST",
        query: callbackQuery("1700000001", "n2", encrypt, "forged"),
        body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
      },
      crypto,
      (message) => received.push(message),
      () => {},
    );
    expect(response.status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("rejects a message encrypted for another corp", () => {
    const encrypt = encryptForTest(innerXml({ FromUserName: "zhangsan", MsgType: "text", Content: "x", MsgId: "1" }), "other-corp");
    const received: InboundMessage[] = [];
    const response = handleWecomCallback(
      {
        method: "POST",
        query: callbackQuery("1700000001", "n2", encrypt),
        body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
      },
      crypto,
      (message) => received.push(message),
      () => {},
    );
    expect(response.status).toBe(400);
    expect(received).toHaveLength(0);
  });

  it("ignores messages that are not text", () => {
    const encrypt = encryptForTest(innerXml({ FromUserName: "zhangsan", MsgType: "image", MsgId: "2" }));
    const received: InboundMessage[] = [];
    const response = handleWecomCallback(
      {
        method: "POST",
        query: callbackQuery("1700000001", "n2", encrypt),
        body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
      },
      crypto,
      (message) => received.push(message),
      () => {},
    );
    expect(response.status).toBe(200);
    expect(received).toHaveLength(0);
  });
});

describe("WeCom settings", () => {
  const base = { OMC_WECOM_CORP_ID: CORP_ID, OMC_WECOM_AGENT_ID: "1000002", OMC_WECOM_SECRET: "app-secret" };

  it("binds the callback listener to 127.0.0.1 unless OMC_WECOM_HOST names another address", () => {
    expect(wecomSettings({ ...base, OMC_WECOM_PORT: "8443" })?.host).toBe("127.0.0.1");
    expect(wecomSettings({ ...base, OMC_WECOM_PORT: "8443", OMC_WECOM_HOST: "10.0.0.5" })?.host).toBe("10.0.0.5");
  });
});

describe("WeCom send", () => {
  const env = {
    OMC_WECOM_CORP_ID: CORP_ID,
    OMC_WECOM_AGENT_ID: "1000002",
    OMC_WECOM_SECRET: "app-secret",
    OMC_WECOM_ALLOWED_USERS: "zhangsan, lisi",
  };

  function fakeFetch(sendBody: unknown = { errcode: 0, errmsg: "ok" }) {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://qyapi.weixin.qq.com/cgi-bin/gettoken?")) {
        return new Response(JSON.stringify({ errcode: 0, errmsg: "ok", access_token: "at", expires_in: 7200 }));
      }
      if (url.startsWith("https://qyapi.weixin.qq.com/cgi-bin/message/send?")) {
        return new Response(JSON.stringify(sendBody));
      }
      throw new Error(`unexpected request ${url} ${String(init?.method)}`);
    });
  }

  it("sends one text to all allowed users joined with | and the agent id", async () => {
    const fetchImpl = fakeFetch();
    const adapter = createWecomAdapter({ env, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await adapter.send(payload)).toEqual({ platform: "wecom", success: true });
    const sendCall = fetchImpl.mock.calls.find(([url]) => String(url).includes("/message/send"));
    expect(String(sendCall?.[0])).toBe("https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=at");
    expect(JSON.parse(String((sendCall?.[1] as RequestInit).body))).toEqual({
      touser: "zhangsan|lisi",
      msgtype: "text",
      agentid: 1000002,
      text: { content: "done" },
      safe: 0,
    });
  });

  it("fetches the access token once and reuses it for the next send", async () => {
    const fetchImpl = fakeFetch();
    const adapter = createWecomAdapter({ env, fetchImpl: fetchImpl as unknown as typeof fetch });
    await adapter.send(payload);
    await adapter.send(payload);
    const tokenCalls = fetchImpl.mock.calls.filter(([url]) => String(url).includes("/gettoken"));
    expect(tokenCalls).toHaveLength(1);
    expect(String(tokenCalls[0][0])).toBe(
      "https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=ww-corp&corpsecret=app-secret",
    );
  });

  it("fetches a new token once the cached one is past its lifetime minus the margin", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(1700000001_000));
    try {
      const fetchImpl = fakeFetch();
      const adapter = createWecomAdapter({ env, fetchImpl: fetchImpl as unknown as typeof fetch });
      const tokenCalls = () => fetchImpl.mock.calls.filter(([url]) => String(url).includes("/gettoken")).length;
      await adapter.send(payload);
      vi.setSystemTime(new Date(1700000001_000 + (7200 - 300) * 1000 - 1000));
      await adapter.send(payload);
      expect(tokenCalls()).toBe(1);
      vi.setSystemTime(new Date(1700000001_000 + (7200 - 300) * 1000 + 1000));
      await adapter.send(payload);
      expect(tokenCalls()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fetches a new token after WeCom refuses the cached one as invalid", async () => {
    let tokens = 0;
    let sends = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/gettoken?")) {
        tokens++;
        return new Response(JSON.stringify({ errcode: 0, errmsg: "ok", access_token: `at${tokens}`, expires_in: 7200 }));
      }
      sends++;
      return new Response(JSON.stringify(sends === 1 ? { errcode: 40014, errmsg: "invalid access_token" } : { errcode: 0, errmsg: "ok" }));
    });
    const adapter = createWecomAdapter({ env, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect((await adapter.send(payload)).success).toBe(false);
    expect(await adapter.send(payload)).toEqual({ platform: "wecom", success: true });
    expect(tokens).toBe(2);
  });

  it("reports a WeCom error code as a failed send", async () => {
    const adapter = createWecomAdapter({
      env,
      fetchImpl: fakeFetch({ errcode: 60020, errmsg: "not allow to access from your ip" }) as unknown as typeof fetch,
    });
    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
    expect(result.error).toContain("60020");
  });

  it("splits text longer than 2048 bytes into several messages", async () => {
    const fetchImpl = fakeFetch();
    const adapter = createWecomAdapter({ env, fetchImpl: fetchImpl as unknown as typeof fetch });
    await adapter.send({ ...payload, message: "x".repeat(5000) });
    const sends = fetchImpl.mock.calls.filter(([url]) => String(url).includes("/message/send"));
    expect(sends).toHaveLength(3);
    expect(WECOM_TEXT_LIMIT_BYTES).toBe(2048);
  });

  it("fails without any allowed recipient", async () => {
    const adapter = createWecomAdapter({
      env: { ...env, OMC_WECOM_ALLOWED_USERS: "" },
      fetchImpl: fakeFetch() as unknown as typeof fetch,
    });
    const result = await adapter.send(payload);
    expect(result.success).toBe(false);
  });

  it("bounds the token request and every send request by one deadline", async () => {
    const fetchImpl = fakeFetch();
    const adapter = createWecomAdapter({ env, fetchImpl: fetchImpl as unknown as typeof fetch });
    await adapter.send({ ...payload, message: "x".repeat(5000) });
    const signals = fetchImpl.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.signal);
    expect(signals).toHaveLength(4);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(new Set(signals).size).toBe(1);
  });

  it("splits by UTF-8 bytes without cutting a character", () => {
    const parts = splitUtf8("é".repeat(1500), 2048);
    expect(parts.every((part) => Buffer.byteLength(part, "utf8") <= 2048)).toBe(true);
    expect(parts.join("")).toBe("é".repeat(1500));
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Status of one raw request; the request target is sent as given. */
function requestStatus(port: number, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: target, method: "GET" }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.setTimeout(3000, () => request.destroy(new Error("no response")));
    request.on("error", reject);
    request.end();
  });
}

/** Retries while the listener is still starting; any other error ends the wait. */
async function requestWhenListening(port: number, target: string): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestStatus(port, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" || attempt >= 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** Status of one POST; a connection the listener drops is reported as "dropped". */
function postStatus(port: number, target: string, body: string): Promise<number | "dropped"> {
  return new Promise((resolve) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: target, method: "POST", headers: { "Content-Length": Buffer.byteLength(body) } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.setTimeout(3000, () => request.destroy());
    request.on("error", () => resolve("dropped"));
    request.end(body);
  });
}

describe("WeCom callback listener", () => {
  it("does not answer 400 to a valid callback whose message handler throws", async () => {
    const port = await freePort();
    const controller = new AbortController();
    const adapter = createWecomAdapter({
      env: {
        OMC_WECOM_CORP_ID: CORP_ID,
        OMC_WECOM_AGENT_ID: "1000002",
        OMC_WECOM_SECRET: "secret",
        OMC_WECOM_TOKEN: TOKEN,
        OMC_WECOM_ENCODING_AES_KEY: AES_KEY,
        OMC_WECOM_PORT: String(port),
      },
    });
    const encrypt = encryptForTest(innerXml({ FromUserName: "zhangsan", MsgType: "text", Content: "hi", MsgId: "11" }));
    const query = callbackQuery(String(Math.floor(Date.now() / 1000)), "n11", encrypt);
    const running = adapter.startInbound!(
      () => {
        throw new Error("router failed");
      },
      controller.signal,
      () => {},
    );
    expect(await requestWhenListening(port, "/")).toBe(400);
    const status = await postStatus(port, `/?${query.toString()}`, `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`);
    expect(status).not.toBe(400);
    controller.abort();
    await running;
  });

  it("answers an absolute-form request target with an invalid port 400 and keeps listening", async () => {
    const port = await freePort();
    const controller = new AbortController();
    const adapter = createWecomAdapter({
      env: {
        OMC_WECOM_CORP_ID: CORP_ID,
        OMC_WECOM_AGENT_ID: "1000002",
        OMC_WECOM_SECRET: "secret",
        OMC_WECOM_TOKEN: TOKEN,
        OMC_WECOM_ENCODING_AES_KEY: AES_KEY,
        OMC_WECOM_PORT: String(port),
      },
    });
    const running = adapter.startInbound!(() => {}, controller.signal, () => {});
    expect(await requestWhenListening(port, "http://x:70000/")).toBe(400);
    expect(await requestStatus(port, "/")).toBeGreaterThanOrEqual(200);
    controller.abort();
    await running;
  });
});
