import { describe, expect, it, vi } from "vitest";
import { qqBotInbound, sendQqBotChat } from "../../platforms/qqbot.js";
import { QQ_MEDIA_TYPE, qqMediaLimitBytes, sendQqMedia } from "../../platforms/qq-media.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt ")]);
const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(16)]);

const ENV: NodeJS.ProcessEnv = {
  OMC_CHANNEL_MEDIA: "1",
  OMC_QQBOT_APP_ID: "app-1",
  OMC_QQBOT_CLIENT_SECRET: "secret-1",
  OMC_QQBOT_TOKEN_URL: "https://token.test/app/getAppAccessToken",
  OMC_QQBOT_API_BASE: "https://api.test",
};

interface Call {
  url: string;
  method: string;
  body?: Record<string, unknown>;
}

/** Fake QQ API and media host: the token, one media URL serving `media`, the upload and the message endpoints. */
function fakeQq(media: Uint8Array): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url === ENV.OMC_QQBOT_TOKEN_URL) {
      return jsonResponse({ access_token: "token-1", expires_in: 7200 });
    }
    if (url === "https://media.test/file") return new Response(new Uint8Array(media), { status: 200 });
    if (url.endsWith("/files")) return jsonResponse({ file_info: "file-info-1" });
    if (url.endsWith("/messages")) return jsonResponse({ id: "message-1" });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function apiCalls(calls: Call[]): Call[] {
  return calls.filter((call) => call.url.startsWith("https://api.test/"));
}

describe("QQ outbound media: file types and limits", () => {
  it("maps the kinds to the platform file types", () => {
    expect(QQ_MEDIA_TYPE).toEqual({ image: 1, video: 2, voice: 3, file: 4 });
    expect(qqMediaLimitBytes("image")).toBe(8 * 1024 * 1024);
    expect(qqMediaLimitBytes("file")).toBe(20 * 1024 * 1024);
  });
});

describe("QQ outbound media: sending", () => {
  it("uploads a PNG with file_type 1, then sends msg_type 7 with the file_info to a group", async () => {
    const { fetchImpl, calls } = fakeQq(PNG);

    const result = await sendQqMedia({
      chat: "group:g1",
      url: "https://media.test/file",
      kind: "image",
      env: ENV,
      fetchImpl,
    });

    expect(result).toEqual({ platform: "qqbot", success: true });
    const api = apiCalls(calls);
    expect(api.map((call) => call.url)).toEqual([
      "https://api.test/v2/groups/g1/files",
      "https://api.test/v2/groups/g1/messages",
    ]);
    expect(api[0].body).toEqual({ file_type: 1, url: "https://media.test/file", srv_send_msg: false });
    expect(api[1].body).toEqual({ msg_type: 7, media: { file_info: "file-info-1" } });
  });

  it("sends a WAV as voice through voice_wav_url, before any SILK conversion", async () => {
    const { fetchImpl, calls } = fakeQq(WAV);

    const result = await sendQqMedia({ chat: "c2c:u1", url: "https://media.test/file", kind: "voice", env: ENV, fetchImpl });

    expect(result.success).toBe(true);
    expect(apiCalls(calls)[0].url).toBe("https://api.test/v2/users/u1/files");
    expect(apiCalls(calls)[0].body).toEqual({ file_type: 3, voice_wav_url: "https://media.test/file", srv_send_msg: false });
  });

  it("refuses an MP3 sent as voice before any upload", async () => {
    const { fetchImpl, calls } = fakeQq(MP3);

    const result = await sendQqMedia({ chat: "group:g1", url: "https://media.test/file", kind: "voice", env: ENV, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/voice must be a WAV file/);
    expect(apiCalls(calls)).toHaveLength(0);
  });

  it("refuses a file whose bytes do not match the requested kind", async () => {
    const { fetchImpl, calls } = fakeQq(WAV);

    const result = await sendQqMedia({ chat: "group:g1", url: "https://media.test/file", kind: "image", env: ENV, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/does not match image/);
    expect(apiCalls(calls)).toHaveLength(0);
  });

  it("refuses an image above the image limit while the stream is read, before any upload", async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(qqMediaLimitBytes("image"))]);
    const { fetchImpl, calls } = fakeQq(big);

    const result = await sendQqMedia({ chat: "group:g1", url: "https://media.test/file", kind: "image", env: ENV, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/too large/);
    expect(apiCalls(calls)).toHaveLength(0);
  });

  it("does nothing while OMC_CHANNEL_MEDIA is off, and never requests a non-https URL", async () => {
    const { fetchImpl, calls } = fakeQq(PNG);

    const off = await sendQqMedia({ chat: "group:g1", url: "https://media.test/file", kind: "image", env: {}, fetchImpl });
    const plain = await sendQqMedia({ chat: "group:g1", url: "http://media.test/file", kind: "image", env: ENV, fetchImpl });

    expect(off.success).toBe(false);
    expect(off.error).toMatch(/OMC_CHANNEL_MEDIA=1/);
    expect(plain.success).toBe(false);
    expect(plain.error).toMatch(/https/);
    expect(calls).toHaveLength(0);
  });
});

describe("QQ outbound media: replies, local bytes and redirects", () => {
  it("sends the file as a passive reply: msg_id and msg_seq 1 on the message", async () => {
    const { fetchImpl, calls } = fakeQq(PNG);

    const result = await sendQqMedia({
      chat: "group:g1",
      url: "https://media.test/file",
      kind: "image",
      env: ENV,
      fetchImpl,
      replyTo: { messageId: "m-9" },
    });

    expect(result.success).toBe(true);
    expect(apiCalls(calls)[1].body).toEqual({ msg_type: 7, media: { file_info: "file-info-1" }, msg_id: "m-9", msg_seq: 1 });
  });

  it("uploads a local file as its bytes, without fetching any URL", async () => {
    const { fetchImpl, calls } = fakeQq(PNG);

    const result = await sendQqMedia({ chat: "group:g1", bytes: PNG, kind: "image", env: ENV, fetchImpl });

    expect(result.success).toBe(true);
    expect(calls.some((call) => call.url === "https://media.test/file")).toBe(false);
    expect(apiCalls(calls)[0].body).toEqual({ file_type: 1, file_data: PNG.toString("base64"), srv_send_msg: false });
  });

  it("refuses voice bytes, since the platform converts only a WAV URL, and sends nothing", async () => {
    const { fetchImpl, calls } = fakeQq(WAV);

    const result = await sendQqMedia({ chat: "group:g1", bytes: WAV, kind: "voice", env: ENV, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/WAV https URL/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a redirect from the media URL in the result, before any upload", async () => {
    const fetched: string[] = [];
    const inits: Array<RequestInit | undefined> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      fetched.push(String(input));
      inits.push(init);
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.test/file" } });
    }) as typeof fetch;

    const result = await sendQqMedia({ chat: "group:g1", url: "https://media.test/file", kind: "image", env: ENV, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/redirect refused/);
    expect(fetched).toEqual(["https://media.test/file"]);
    expect(inits[0]?.redirect).toBe("manual");
  });

  it("gives the file upload its own 120-second limit, and the other requests the default limit", async () => {
    const { fetchImpl } = fakeQq(PNG);
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    try {
      const result = await sendQqMedia({ chat: "group:g1", bytes: PNG, kind: "image", env: ENV, fetchImpl });

      expect(result.success).toBe(true);
      expect(timeouts.mock.calls.filter(([ms]) => ms === 120_000)).toHaveLength(1);
    } finally {
      timeouts.mockRestore();
    }
  });

  it("reports a failed download in the result instead of throwing", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    const result = await sendQqMedia({ chat: "group:g1", url: "https://media.test/file", kind: "image", env: ENV, fetchImpl });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/media download failed/);
  });

  it("sends a text as a passive reply when it has a reply target", async () => {
    const { fetchImpl, calls } = fakeQq(PNG);

    const result = await sendQqBotChat("group:g9", "hello", ENV, fetchImpl, { messageId: "m-3" });

    expect(result.success).toBe(true);
    expect(apiCalls(calls)[0].body).toEqual({ content: "hello", msg_type: 0, msg_id: "m-3", msg_seq: 1 });
  });
});

describe("QQ chat helpers", () => {
  it("sends text to a chat through its own messages endpoint", async () => {
    const { fetchImpl, calls } = fakeQq(PNG);

    const result = await sendQqBotChat("group:g9", "hello", ENV, fetchImpl);

    expect(result.success).toBe(true);
    expect(apiCalls(calls)[0].url).toBe("https://api.test/v2/groups/g9/messages");
    expect(apiCalls(calls)[0].body).toEqual({ content: "hello", msg_type: 0 });
  });

  it("marks a group @-message as a group message and a C2C message as private", () => {
    expect(
      qqBotInbound({ op: 0, s: 2, t: "GROUP_AT_MESSAGE_CREATE", d: { id: "m2", content: "hi", group_openid: "g1", author: { member_openid: "u2" } } }),
    ).toMatchObject({ chat: "group:g1", group: true });
    expect(qqBotInbound({ op: 0, t: "C2C_MESSAGE_CREATE", d: { id: "m1", content: "hi", author: { user_openid: "u1" } } })).not.toHaveProperty("group");
  });
});
