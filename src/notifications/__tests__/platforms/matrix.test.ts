import { describe, expect, it, vi } from "vitest";
import {
  matrixEncryptionCheck,
  matrixSettings,
  reactionDecision,
  runMatrixInbound,
  sendMatrix,
  type MatrixSettings,
  type MatrixSyncStore,
} from "../../platforms/matrix.js";
import { parseApprovalReply } from "../../reply-listener.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";

const HOMESERVER = "https://matrix.example";
const ROOM = "!room:matrix.example";
const DM = "!dm:matrix.example";
const BOT = "@omc:matrix.example";
const ALICE = "@alice:matrix.example";

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "build finished",
  timestamp: "2026-12-18T00:00:00.000Z",
};

const env = {
  OMC_MATRIX_HOMESERVER_URL: HOMESERVER,
  OMC_MATRIX_TOKEN: "mt_x",
  OMC_MATRIX_ROOM_ID: ROOM,
};

const settings: MatrixSettings = { homeserverUrl: HOMESERVER, token: "mt_x", roomId: ROOM, e2eeMode: "off" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function fakeFetch(handler: Handler) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handler(new URL(String(input)), init ?? {}),
  );
}

function asFetch(fake: ReturnType<typeof fakeFetch>): typeof fetch {
  return fake as unknown as typeof fetch;
}

function memoryStore(initial?: string): MatrixSyncStore & { saved: string[] } {
  let since = initial;
  const saved: string[] = [];
  return {
    load: () => since,
    save(token) {
      since = token;
      saved.push(token);
    },
    saved,
  };
}

function roomMessage(eventId: string, sender: string, body: string, content: Record<string, unknown> = {}) {
  return { type: "m.room.message", event_id: eventId, sender, content: { msgtype: "m.text", body, ...content } };
}

function reaction(eventId: string, sender: string, target: string, key: string) {
  return {
    type: "m.reaction",
    event_id: eventId,
    sender,
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: target, key } },
  };
}

function syncBody(nextBatch: string, rooms: Record<string, unknown[]> = {}, direct?: Record<string, string[]>) {
  const join = Object.fromEntries(Object.entries(rooms).map(([room, events]) => [room, { timeline: { events } }]));
  const body: Record<string, unknown> = { next_batch: nextBatch, rooms: { join } };
  if (direct) body.account_data = { events: [{ type: "m.direct", content: direct }] };
  return body;
}

/** Serve the given sync bodies in order, then stop the loop. Returns what was delivered and logged. */
async function drive(
  syncs: object[],
  store: MatrixSyncStore,
  options: {
    settings?: MatrixSettings;
    isApprovalTarget?: (eventId: string) => boolean;
    sleep?: () => Promise<void>;
    /** Content of the m.direct account data; omit to answer 404, as a server does when there is none. */
    directAccount?: Record<string, string[]>;
  } = {},
) {
  const controller = new AbortController();
  const received: InboundMessage[] = [];
  const logs: string[] = [];
  let syncIndex = 0;
  const fetchImpl = fakeFetch((url) => {
    if (url.pathname === "/_matrix/client/v3/account/whoami") return jsonResponse({ user_id: BOT });
    if (url.pathname === `/_matrix/client/v3/user/${encodeURIComponent(BOT)}/account_data/m.direct`) {
      return options.directAccount ? jsonResponse(options.directAccount) : jsonResponse({ errcode: "M_NOT_FOUND" }, 404);
    }
    if (url.pathname === "/_matrix/client/v3/sync") {
      const body = syncs[syncIndex];
      syncIndex++;
      if (syncIndex === syncs.length) controller.abort();
      return jsonResponse(body);
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });
  await runMatrixInbound({
    settings: options.settings ?? settings,
    signal: controller.signal,
    log: (message) => logs.push(message),
    fetchImpl: asFetch(fetchImpl),
    sleep: options.sleep ?? (async () => {}),
    syncStore: store,
    isApprovalTarget: options.isApprovalTarget ?? (() => false),
    onMessage: (message) => received.push(message),
  });
  return { received, logs, fetchImpl };
}

describe("matrix publish", () => {
  it("publishes the text to the room and returns the event id", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse({ event_id: "$ev1" }));
    const result = await sendMatrix(payload, env, asFetch(fetchImpl));
    expect(result).toEqual({ platform: "matrix", success: true, messageId: "$ev1" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("PUT");
    expect(url.startsWith(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.message/`)).toBe(true);
    expect(JSON.parse(init.body as string)).toEqual({ msgtype: "m.text", body: "build finished" });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer mt_x");
  });

  it("gives each publication its own transaction id", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse({ event_id: "$ev" }));
    await sendMatrix(payload, env, asFetch(fetchImpl));
    await sendMatrix(payload, env, asFetch(fetchImpl));
    const [first, second] = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(first).not.toBe(second);
  });

  it("reports a missing room id without a request", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse({}));
    const result = await sendMatrix(payload, { ...env, OMC_MATRIX_ROOM_ID: undefined }, asFetch(fetchImpl));
    expect(result).toEqual({ platform: "matrix", success: false, error: "OMC_MATRIX_ROOM_ID is not set" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports an HTTP failure", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse({ errcode: "M_FORBIDDEN" }, 403));
    const result = await sendMatrix(payload, env, asFetch(fetchImpl));
    expect(result.success).toBe(false);
    expect(result.error).toContain("HTTP 403");
  });

  it("refuses to send in plaintext when E2EE is required", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse({ event_id: "$ev" }));
    const result = await sendMatrix(payload, { ...env, OMC_MATRIX_E2EE_MODE: "required" }, asFetch(fetchImpl));
    expect(result.success).toBe(false);
    expect(result.error).toContain("required");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("matrix settings", () => {
  it("is null without a homeserver and token, and trims the trailing slash", () => {
    expect(matrixSettings({ OMC_MATRIX_HOMESERVER_URL: HOMESERVER })).toBeNull();
    expect(matrixSettings({ OMC_MATRIX_TOKEN: "mt_x" })).toBeNull();
    expect(matrixSettings({ ...env, OMC_MATRIX_HOMESERVER_URL: `${HOMESERVER}///` })?.homeserverUrl).toBe(HOMESERVER);
  });

  it("defaults the E2EE mode to off and rejects an unknown mode", () => {
    expect(matrixSettings(env)?.e2eeMode).toBe("off");
    expect(() => matrixSettings({ ...env, OMC_MATRIX_E2EE_MODE: "maybe" })).toThrow("OMC_MATRIX_E2EE_MODE");
  });

  it("refuses in required mode, warns in optional mode, and is silent in off mode", () => {
    expect(matrixEncryptionCheck({ ...settings, e2eeMode: "required" })).toMatchObject({ ok: false });
    expect(matrixEncryptionCheck({ ...settings, e2eeMode: "optional" })).toEqual({
      ok: true,
      warning: expect.stringContaining("unencrypted"),
    });
    expect(matrixEncryptionCheck({ ...settings, e2eeMode: "off" })).toEqual({ ok: true });
  });
});

describe("reaction decisions", () => {
  it("maps thumbs up and down, with or without the variation selector, and ignores other reactions", () => {
    expect(reactionDecision("👍")).toBe("approve");
    expect(reactionDecision("👍\uFE0F")).toBe("approve");
    expect(reactionDecision("👎")).toBe("deny");
    expect(reactionDecision("❤️")).toBeNull();
  });

  it("turns the decision words into the approval decisions of the gate", () => {
    expect(parseApprovalReply("approve")).toBe("approved");
    expect(parseApprovalReply("deny")).toBe("denied");
  });
});

describe("matrix inbound", () => {
  it("skips the first sync as a baseline and resumes the next sync from its batch", async () => {
    const store = memoryStore();
    const first = syncBody("s1", { [ROOM]: [roomMessage("$b1", ALICE, `${BOT} old`)] });
    const second = syncBody("s2", { [ROOM]: [roomMessage("$m2", ALICE, `${BOT} continue`)] });
    const { received, fetchImpl } = await drive([first, second], store);
    expect(received).toEqual([
      expect.objectContaining({ platform: "matrix", chat: ROOM, senderId: ALICE, messageId: "$m2", text: `${BOT} continue` }),
    ]);
    expect(store.saved).toEqual(["s1", "s2"]);
    const syncUrls = fetchImpl.mock.calls.map((call) => String(call[0])).filter((url) => url.includes("/sync"));
    expect(new URL(syncUrls[0]).searchParams.has("since")).toBe(false);
    expect(new URL(syncUrls[0]).searchParams.get("timeout")).toBe("30000");
    expect(new URL(syncUrls[1]).searchParams.get("since")).toBe("s1");
  });

  it("delivers the messages of a sync that follows a stored batch", async () => {
    const store = memoryStore("s0");
    const { received } = await drive([syncBody("s1", { [ROOM]: [roomMessage("$m1", ALICE, `${BOT} go`)] })], store);
    expect(received.map((message) => message.messageId)).toEqual(["$m1"]);
  });

  it("requires a mention in rooms and no mention in direct messages", async () => {
    const store = memoryStore("s0");
    const body = syncBody(
      "s1",
      {
        [ROOM]: [
          roomMessage("$r1", ALICE, "no mention here"),
          roomMessage("$r2", ALICE, `${BOT} do it`),
          roomMessage("$r3", ALICE, "ping", { "m.mentions": { user_ids: [BOT] } }),
        ],
        [DM]: [roomMessage("$d1", ALICE, "hi there")],
      },
      { [ALICE]: [DM] },
    );
    const { received } = await drive([body], store);
    expect(received.map((message) => message.messageId)).toEqual(["$r2", "$r3", "$d1"]);
  });

  it("reads m.direct once at start, so a direct message after a restart still counts", async () => {
    const store = memoryStore("s0");
    const incremental = syncBody("s1", { [DM]: [roomMessage("$d2", ALICE, "hi again")] });
    const { received } = await drive([incremental], store, { directAccount: { [ALICE]: [DM] } });
    expect(received.map((message) => message.messageId)).toEqual(["$d2"]);
  });

  it("retries the m.direct read after a failed request, so a direct message after a restart still counts", async () => {
    const controller = new AbortController();
    const received: InboundMessage[] = [];
    let directReads = 0;
    const fetchImpl = fakeFetch((url) => {
      if (url.pathname === "/_matrix/client/v3/account/whoami") return jsonResponse({ user_id: BOT });
      if (url.pathname === `/_matrix/client/v3/user/${encodeURIComponent(BOT)}/account_data/m.direct`) {
        directReads++;
        return directReads === 1 ? jsonResponse({ errcode: "M_UNKNOWN" }, 502) : jsonResponse({ [ALICE]: [DM] });
      }
      if (url.pathname === "/_matrix/client/v3/sync") {
        const since = url.searchParams.get("since");
        controller.abort();
        expect(since).toBe("s0");
        return jsonResponse(syncBody("s1", { [DM]: [roomMessage("$d3", ALICE, "no mention needed")] }));
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });
    await runMatrixInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: asFetch(fetchImpl),
      sleep: async () => {},
      syncStore: memoryStore("s0"),
      isApprovalTarget: () => false,
      onMessage: (message) => received.push(message),
    });
    expect(directReads).toBe(2);
    expect(received.map((message) => message.messageId)).toEqual(["$d3"]);
  });

  it("counts a mention only when the whole user id is named", async () => {
    const events = [
      roomMessage("$evil", ALICE, "ask @omc:matrix.example.evil.org"),
      roomMessage("$longer", ALICE, "ask @omc:matrix.examples"),
      roomMessage("$sentence", ALICE, "ask @omc:matrix.example."),
      roomMessage("$plain", ALICE, "ask @omc:matrix.example please"),
    ];
    const { received } = await drive([syncBody("s1", { [ROOM]: events })], memoryStore("s0"));
    expect(received.map((message) => message.messageId)).toEqual(["$sentence", "$plain"]);
  });

  it("passes a thumbs up from a shared room on to the sender gate with the sender's id", async () => {
    const { received } = await drive([syncBody("s1", { [ROOM]: [reaction("$rx4", ALICE, "$approval", "👍")] })], memoryStore("s0"), {
      isApprovalTarget: (id) => id === "$approval",
    });
    expect(received).toEqual([
      { platform: "matrix", chat: ROOM, senderId: ALICE, sender: ALICE, messageId: "$rx4", text: "approve", replyTo: "$approval" },
    ]);
  });

  it("reports the replied-to event as replyTo", async () => {
    const store = memoryStore("s0");
    const body = syncBody(
      "s1",
      { [DM]: [roomMessage("$q", ALICE, "answer", { "m.relates_to": { "m.in_reply_to": { event_id: "$notice" } } })] },
      { [ALICE]: [DM] },
    );
    const { received } = await drive([body], store);
    expect(received).toEqual([expect.objectContaining({ messageId: "$q", replyTo: "$notice" })]);
  });

  it("drops own messages, edits and non-text messages", async () => {
    const store = memoryStore("s0");
    const body = syncBody(
      "s1",
      {
        [DM]: [
          roomMessage("$own", BOT, "hello"),
          roomMessage("$edit", ALICE, "* fixed", { "m.relates_to": { rel_type: "m.replace", event_id: "$orig" } }),
          { type: "m.room.message", event_id: "$img", sender: ALICE, content: { msgtype: "m.image", body: "pic.png" } },
          roomMessage("$ok", ALICE, "kept"),
        ],
      },
      { [ALICE]: [DM] },
    );
    const { received } = await drive([body], store);
    expect(received.map((message) => message.messageId)).toEqual(["$ok"]);
  });

  it("delivers a thumbs up on an approval message as approve, a thumbs down as deny, and drops other reactions", async () => {
    const store = memoryStore("s0");
    const body = syncBody(
      "s1",
      {
        [DM]: [
          reaction("$rx1", ALICE, "$approval", "👍\uFE0F"),
          reaction("$rx2", ALICE, "$plain", "👍"),
          reaction("$rx3", ALICE, "$approval", "👎"),
        ],
      },
      { [ALICE]: [DM] },
    );
    const { received } = await drive([body], store, { isApprovalTarget: (id) => id === "$approval" });
    expect(received.map((message) => ({ messageId: message.messageId, text: message.text, replyTo: message.replyTo }))).toEqual([
      { messageId: "$rx1", text: "approve", replyTo: "$approval" },
      { messageId: "$rx3", text: "deny", replyTo: "$approval" },
    ]);
    expect(parseApprovalReply(received[0].text)).toBe("approved");
  });

  it("retries a failed sync after the first backoff pause", async () => {
    const controller = new AbortController();
    const sleep = vi.fn(async () => {});
    let syncCalls = 0;
    const fetchImpl = fakeFetch((url) => {
      if (url.pathname === "/_matrix/client/v3/account/whoami") return jsonResponse({ user_id: BOT });
      if (url.pathname === `/_matrix/client/v3/user/${encodeURIComponent(BOT)}/account_data/m.direct`) {
        return jsonResponse({ errcode: "M_NOT_FOUND" }, 404);
      }
      syncCalls++;
      if (syncCalls === 1) return jsonResponse({ errcode: "M_UNKNOWN" }, 500);
      controller.abort();
      return jsonResponse(syncBody("s1"));
    });
    await runMatrixInbound({
      settings,
      signal: controller.signal,
      log: () => {},
      fetchImpl: asFetch(fetchImpl),
      sleep,
      syncStore: memoryStore("s0"),
      isApprovalTarget: () => false,
      onMessage: () => {},
    });
    expect(syncCalls).toBe(2);
    expect(sleep).toHaveBeenCalledWith(2000, expect.any(AbortSignal));
  });

  it("stops at 401 after one log line and never delivers", async () => {
    const controller = new AbortController();
    const logs: string[] = [];
    const onMessage = vi.fn();
    const fetchImpl = fakeFetch((url) => {
      if (url.pathname === "/_matrix/client/v3/account/whoami") return jsonResponse({ user_id: BOT });
      if (url.pathname === `/_matrix/client/v3/user/${encodeURIComponent(BOT)}/account_data/m.direct`) {
        return jsonResponse({ errcode: "M_NOT_FOUND" }, 404);
      }
      return jsonResponse({ errcode: "M_UNKNOWN_TOKEN" }, 401);
    });
    await runMatrixInbound({
      settings,
      signal: controller.signal,
      log: (message) => logs.push(message),
      fetchImpl: asFetch(fetchImpl),
      sleep: async () => {},
      syncStore: memoryStore("s0"),
      isApprovalTarget: () => false,
      onMessage,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("401");
    expect(logs[0]).not.toContain("mt_x");
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("refuses to start in required mode before any request", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse({}));
    await expect(
      runMatrixInbound({
        settings: { ...settings, e2eeMode: "required" },
        signal: new AbortController().signal,
        log: () => {},
        fetchImpl: asFetch(fetchImpl),
        sleep: async () => {},
        syncStore: memoryStore(),
        isApprovalTarget: () => false,
        onMessage: () => {},
      }),
    ).rejects.toThrow("required");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("logs one warning in optional mode and runs unencrypted", async () => {
    const { logs, received } = await drive(
      [syncBody("s1", { [DM]: [roomMessage("$ok", ALICE, "hi")] }, { [ALICE]: [DM] })],
      memoryStore("s0"),
      { settings: { ...settings, e2eeMode: "optional" } },
    );
    expect(logs.filter((line) => line.includes("unencrypted"))).toHaveLength(1);
    expect(received.map((message) => message.messageId)).toEqual(["$ok"]);
  });
});
