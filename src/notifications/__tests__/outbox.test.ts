/**
 * Delivery outbox (OMC_NOTIFY_OUTBOX=1): a failed webhook delivery is queued
 * as one file, drained later, and moved to corrupt/ or expired/ by the rules
 * of the outbox. With the switch off sendWebhook keeps its old behaviour and
 * creates no queue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  drainAfterSuccess,
  drainOutbox,
  enqueueDelivery,
  flushChildArgs,
  outboxRoot,
  SIGNATURE_HEADER,
  signBody,
  type DrainReport,
  type OutboxInput,
} from "../outbox.js";
import { sendWebhook } from "../dispatcher.js";
import { notify } from "../index.js";
import { relayFlushCommand } from "../../cli/commands/relay.js";
import { setOffRecord } from "../../../scripts/lib/off-record-gate.mjs";
import type { NotificationPayload } from "../types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const notificationConfig = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../config.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getNotificationConfig: () => notificationConfig.current,
    isEventEnabled: () => true,
    getVerbosity: () => "session",
    isEventAllowedByVerbosity: () => true,
  };
});
vi.mock("../tmux.js", () => ({
  getCurrentTmuxSession: () => null,
  getCurrentTmuxPaneId: () => null,
}));

// The stored secret literals are set per test; without a set, the real reader runs.
const secretStore = vi.hoisted(() => ({ current: null as null | { literals: string[]; notice: string; withheld: string } }));
vi.mock("../../../scripts/lib/secret-literals.mjs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    loadSecretLiterals: (...args: unknown[]) =>
      secretStore.current ?? (actual.loadSecretLiterals as (...rest: unknown[]) => unknown)(...args),
  };
});

// The flush child is recorded, not started: the tests run the drain in this process.
const spawned = vi.hoisted(() => ({ args: [] as string[][] }));

// A test can run code at the moment a drain claims a queue file (before its utimes call),
// and can make a read of a queue file fail (a hook that throws simulates a file that is gone).
const fsHooks = vi.hoisted(() => ({
  beforeUtimes: null as null | ((file: string) => void),
  beforeRead: null as null | ((file: string) => void),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    utimesSync: (...args: Parameters<typeof actual.utimesSync>) => {
      fsHooks.beforeUtimes?.(String(args[0]));
      return actual.utimesSync(...args);
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      fsHooks.beforeRead?.(String(args[0]));
      return actual.readFileSync(...args);
    },
  };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (_command: string, args: string[]) => {
      spawned.args.push(args);
      return { on: () => undefined, unref: () => undefined };
    },
  };
});

function queuedInput(url: string): OutboxInput {
  return {
    kind: "notify",
    url,
    method: "POST",
    secretEnv: null,
    sessionIds: [],
    createdAt: new Date().toISOString(),
    body: { event: "session-idle" },
  };
}

interface Receiver {
  url: string;
  server: Server;
  status: "down" | number;
  received: Array<{ requestId: string | undefined; body: string }>;
}

/** A loopback receiver. Status "down" drops the connection after reading the body. */
async function startReceiver(): Promise<Receiver> {
  const receiver: Receiver = { url: "", server: createServer(), status: "down", received: [] };
  receiver.server.on("request", (req: IncomingMessage, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const status = receiver.status;
      if (status === "down") {
        req.socket.destroy();
        return;
      }
      receiver.received.push({ requestId: req.headers["x-request-id"] as string | undefined, body });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => receiver.server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = receiver.server.address() as AddressInfo;
  receiver.url = `http://127.0.0.1:${port}/hook`;
  return receiver;
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function queuedFiles(): string[] {
  const root = outboxRoot();
  return existsSync(root) ? readdirSync(root).filter((name) => name.endsWith(".json")) : [];
}

function payload(): NotificationPayload {
  return {
    event: "session-idle",
    sessionId: "s1",
    message: "idle",
    timestamp: new Date().toISOString(),
  };
}

describe("notification outbox", () => {
  let home: string;
  let receiver: Receiver;
  let previousHome: string | undefined;
  let previousSwitch: string | undefined;
  let previousWebhook: string | undefined;

  beforeEach(async () => {
    spawned.args.length = 0;
    home = mkdtempSync(join(tmpdir(), "omc-outbox-"));
    previousHome = process.env.OMC_HOME;
    previousSwitch = process.env.OMC_NOTIFY_OUTBOX;
    previousWebhook = process.env.OMC_WEBHOOK;
    process.env.OMC_HOME = home;
    process.env.OMC_NOTIFY_OUTBOX = "1";
    process.env.OMC_JEV_LOG_DIR = join(home, "jev");
    // The webhook platform sends only while its OMC_* switch is set (getEnabledPlatforms).
    process.env.OMC_WEBHOOK = "1";
    receiver = await startReceiver();
    notificationConfig.current = { enabled: true, webhook: { enabled: true, url: receiver.url } };
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    secretStore.current = null;
    delete process.env.OMC_OFF_RECORD;
    delete process.env.OMC_JEV_LOG_DIR;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    await stopServer(receiver.server);
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    if (previousSwitch === undefined) delete process.env.OMC_NOTIFY_OUTBOX;
    else process.env.OMC_NOTIFY_OUTBOX = previousSwitch;
    if (previousWebhook === undefined) delete process.env.OMC_WEBHOOK;
    else process.env.OMC_WEBHOOK = previousWebhook;
    rmSync(home, { recursive: true, force: true });
  });

  it("queues a failed delivery as one file and sends it with the queued id once the receiver answers", async () => {
    await notify("session-idle", { sessionId: "s1" });
    const [file] = queuedFiles();
    expect(queuedFiles()).toHaveLength(1);

    receiver.status = 200;
    const report = await drainOutbox();

    expect(report).toMatchObject({ sent: 1, corrupt: 0, expired: 0, pending: 0 });
    expect(queuedFiles()).toHaveLength(0);
    expect(receiver.received).toHaveLength(1);
    expect(receiver.received[0].requestId).toBe(file.replace(/\.json$/, ""));
  });

  it.each([401, 403, 408, 429, 503])("queues a delivery the receiver answers with %i", async (status) => {
    receiver.status = status;
    await notify("session-idle", { sessionId: "s1" });
    expect(queuedFiles()).toHaveLength(1);
  });

  it("does not queue a delivery the receiver answers with 400", async () => {
    receiver.status = 400;
    await notify("session-idle", { sessionId: "s1" });
    expect(queuedFiles()).toHaveLength(0);
  });

  it("marks a webhook result queued only when the failed delivery was persisted", async () => {
    receiver.status = 503;
    expect(await sendWebhook({ enabled: true, url: receiver.url }, payload())).toEqual({
      platform: "webhook",
      success: false,
      error: "HTTP 503",
      queued: true,
    });

    expect(await sendWebhook({ enabled: true, url: receiver.url, retry: false }, payload())).toEqual({
      platform: "webhook",
      success: false,
      error: "HTTP 503",
    });
  });

  it("marks a thrown webhook send queued when the delivery was persisted", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));

    expect(await sendWebhook({ enabled: true, url: receiver.url }, payload())).toEqual({
      platform: "webhook",
      success: false,
      error: "down",
      queued: true,
    });
    expect(queuedFiles()).toHaveLength(1);
  });

  it("does not queue a failed delivery when the webhook sets retry: false", async () => {
    notificationConfig.current = { enabled: true, webhook: { enabled: true, url: receiver.url, retry: false } };
    receiver.status = 503;
    await notify("session-idle", { sessionId: "s1" });
    expect(queuedFiles()).toHaveLength(0);
  });

  it("does not queue a failed delivery of a webhook with custom headers, since the queue stores none", async () => {
    notificationConfig.current = {
      enabled: true,
      webhook: { enabled: true, url: receiver.url, headers: { Authorization: "Bearer token-value" } },
    };
    receiver.status = 401;
    await notify("session-idle", { sessionId: "s1" });
    expect(queuedFiles()).toHaveLength(0);
  });

  it("moves a delivery the receiver rejects with 400 to corrupt/", async () => {
    await notify("session-idle", { sessionId: "s1" });
    receiver.status = 400;

    const report = await drainOutbox();

    expect(report.corrupt).toBe(1);
    expect(queuedFiles()).toHaveLength(0);
    expect(readdirSync(join(outboxRoot(), "corrupt"))).toHaveLength(1);
  });

  it("moves a notify delivery the receiver rejects with 422 to corrupt/", async () => {
    enqueueDelivery("notify-422", queuedInput(receiver.url));
    receiver.status = 422;

    expect(await drainOutbox()).toMatchObject({ sent: 0, corrupt: 1, refused: 0, pending: 0 });
    expect(readdirSync(join(outboxRoot(), "corrupt"))).toEqual(["notify-422.json"]);
  });

  it("removes an observation the receiver rejects with 422 and keeps nothing in corrupt/", async () => {
    enqueueDelivery("observation-422", { ...queuedInput(receiver.url), kind: "observation" });
    receiver.status = 422;

    expect(await drainOutbox()).toMatchObject({ sent: 0, corrupt: 0, refused: 1, pending: 0 });
    expect(queuedFiles()).toHaveLength(0);
    expect(existsSync(join(outboxRoot(), "corrupt"))).toBe(false);
  });

  it("keeps a delivery the receiver answers with 503", async () => {
    await notify("session-idle", { sessionId: "s1" });
    receiver.status = 503;

    const report = await drainOutbox();

    expect(report).toMatchObject({ sent: 0, corrupt: 0, pending: 1 });
    expect(queuedFiles()).toHaveLength(1);
  });

  it("moves a delivery older than seven days to expired/ without sending it", async () => {
    await notify("session-idle", { sessionId: "s1" });
    receiver.status = 200;

    const report = await drainOutbox({ now: Date.now() + 8 * DAY_MS });

    expect(report.expired).toBe(1);
    expect(receiver.received).toHaveLength(0);
    expect(readdirSync(join(outboxRoot(), "expired"))).toHaveLength(1);
  });

  it("leaves sendWebhook unchanged and creates no queue when the switch is off", async () => {
    delete process.env.OMC_NOTIFY_OUTBOX;
    const fetchMock = vi.fn().mockRejectedValue(new Error("down"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendWebhook({ enabled: true, url: "https://example.com/hook" }, payload());

    expect(result).toEqual({ platform: "webhook", success: false, error: "down" });
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ "Content-Type": "application/json" });
    expect(existsSync(outboxRoot())).toBe(false);
  });

  it("sends each queued delivery once when two drains run at the same time", async () => {
    receiver.status = 200;
    enqueueDelivery("par-1", queuedInput(receiver.url));
    enqueueDelivery("par-2", queuedInput(receiver.url));

    const [first, second] = await Promise.all([drainOutbox(), drainOutbox()]);

    expect(first.sent + second.sent).toBe(2);
    expect(receiver.received.map((item) => item.requestId).sort()).toEqual(["par-1", "par-2"]);
  });

  it("counts a delivery another drain took between listing and claiming as not sent here", async () => {
    enqueueDelivery("lost-1", queuedInput(receiver.url));
    receiver.status = 200;
    const queued = join(outboxRoot(), "lost-1.json");
    fsHooks.beforeUtimes = (file) => {
      if (file !== queued) return;
      fsHooks.beforeUtimes = null;
      rmSync(queued);
    };

    try {
      expect(await drainOutbox()).toMatchObject({ sent: 0, pending: 0 });
    } finally {
      fsHooks.beforeUtimes = null;
    }
    expect(receiver.received).toHaveLength(0);
  });

  it("sends a delivery another drain released just before this drain claimed it, instead of quarantining it", async () => {
    enqueueDelivery("released-1", queuedInput(receiver.url));
    receiver.status = 200;
    const queued = join(outboxRoot(), "released-1.json");
    // The first read misses the file, as it does for a file another drain held in sending/ at that moment.
    fsHooks.beforeRead = (file) => {
      if (file !== queued) return;
      fsHooks.beforeRead = null;
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };

    try {
      expect(await drainOutbox()).toMatchObject({ sent: 1, corrupt: 0 });
    } finally {
      fsHooks.beforeRead = null;
    }
    expect(receiver.received.map((item) => item.requestId)).toEqual(["released-1"]);
    expect(existsSync(join(outboxRoot(), "corrupt"))).toBe(false);
  });

  it("does not treat a freshly claimed delivery queued long ago as an abandoned claim", async () => {
    enqueueDelivery("old-1", queuedInput(receiver.url));
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(join(outboxRoot(), "old-1.json"), elevenMinutesAgo, elevenMinutesAgo);
    receiver.status = 200;
    let concurrent: DrainReport | undefined;
    // The delivery is in flight while a second drain runs: it must not release the claim.
    const fetchImpl: typeof fetch = async (input, init) => {
      concurrent ??= await drainOutbox();
      return fetch(input, init);
    };

    expect(await drainOutbox({ fetchImpl })).toMatchObject({ sent: 1 });
    expect(concurrent).toMatchObject({ sent: 0 });
    expect(receiver.received.map((item) => item.requestId)).toEqual(["old-1"]);
  });

  it("claims each batch just before sending it, so a second drain does not take a long drain's claims", async () => {
    receiver.status = 200;
    const ids = Array.from({ length: 40 }, (_, index) => `batch-${String(index).padStart(2, "0")}`);
    ids.forEach((id, index) => enqueueDelivery(id, queuedInput(receiver.url), Date.now() - (ids.length - index) * 1000));

    // Only Date is faked. Eleven minutes pass during the first batch; the second drain starts while the
    // second batch is in flight. Claims older than ten minutes would be released by that drain.
    vi.useFakeTimers({ toFake: ["Date"] });
    let requests = 0;
    let concurrent: Promise<DrainReport> | undefined;
    const fetchImpl: typeof fetch = (input, init) => {
      requests += 1;
      if (requests === 16) vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      if (requests === 17) concurrent = drainOutbox();
      return fetch(input, init);
    };

    try {
      const first = await drainOutbox({ fetchImpl });
      const second = await concurrent;
      expect(first.sent + (second?.sent ?? 0)).toBe(ids.length);
    } finally {
      vi.useRealTimers();
    }
    expect(receiver.received.map((item) => item.requestId).sort()).toEqual([...ids].sort());
  });

  it("returns a claim left by a stopped drain to the queue only after ten minutes", async () => {
    enqueueDelivery("claimed-1", queuedInput(receiver.url));
    const sending = join(outboxRoot(), "sending");
    mkdirSync(sending, { recursive: true });
    renameSync(join(outboxRoot(), "claimed-1.json"), join(sending, "claimed-1.json"));
    receiver.status = 200;

    expect(await drainOutbox()).toMatchObject({ sent: 0 });
    expect(receiver.received).toHaveLength(0);

    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(join(sending, "claimed-1.json"), elevenMinutesAgo, elevenMinutesAgo);
    expect(await drainOutbox()).toMatchObject({ sent: 1 });
    expect(receiver.received.map((item) => item.requestId)).toEqual(["claimed-1"]);
    expect(queuedFiles()).toHaveLength(0);
  });

  it("sends a backlog queued during an outage with the next successful webhook", async () => {
    await notify("session-idle", { sessionId: "s1" });
    const [backlog] = queuedFiles();
    expect(backlog).toBeDefined();
    spawned.args.length = 0;

    receiver.status = 200;
    await notify("session-idle", { sessionId: "s2" });
    expect(spawned.args).toEqual([flushChildArgs(new URL("../outbox.ts", import.meta.url).href)]);

    // The spawned child runs this drain; it runs here in the test process.
    expect(await drainOutbox()).toMatchObject({ sent: 1 });
    expect(receiver.received.map((item) => item.requestId)).toContain(backlog.replace(/\.json$/, ""));
  });

  it("starts at most one drain a minute after a success, and none while the queue is empty", () => {
    const at = Date.parse("2026-12-22T10:00:00Z");
    drainAfterSuccess(at);
    expect(spawned.args).toHaveLength(0);

    enqueueDelivery("minute-1", queuedInput("https://example.com/hook"));
    drainAfterSuccess(at);
    drainAfterSuccess(at + 30_000);
    expect(spawned.args).toHaveLength(1);
    drainAfterSuccess(at + 61_000);
    expect(spawned.args).toHaveLength(2);
  });

  it("does not send a queued delivery whose session became off-record before the drain", async () => {
    process.env.OMC_OFF_RECORD = "1";
    await notify("session-idle", { sessionId: "s-off" });
    expect(queuedFiles()).toHaveLength(1);

    setOffRecord({ sessionId: "s-off", offRecord: true });
    receiver.status = 200;
    expect(await drainOutbox()).toMatchObject({ sent: 0, offRecord: 1 });
    expect(receiver.received).toHaveLength(0);
    expect(queuedFiles()).toHaveLength(0);
  });

  it("removes a queued delivery of an off-record session without calling fetch", async () => {
    process.env.OMC_OFF_RECORD = "1";
    setOffRecord({ sessionId: "s-off", offRecord: true });
    enqueueDelivery("off-1", { ...queuedInput(receiver.url), sessionIds: ["s-off"] });
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));

    expect(await drainOutbox({ fetchImpl })).toMatchObject({ sent: 0, offRecord: 1 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(queuedFiles()).toHaveLength(0);
  });

  it("removes a queued delivery of an off-record session when the drain runs without the switch", async () => {
    process.env.OMC_OFF_RECORD = "1";
    setOffRecord({ sessionId: "s-off", offRecord: true });
    enqueueDelivery("off-3", { ...queuedInput(receiver.url), sessionIds: ["s-off"] });
    delete process.env.OMC_OFF_RECORD;
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));

    expect(await drainOutbox({ fetchImpl })).toMatchObject({ sent: 0, offRecord: 1 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(queuedFiles()).toHaveLength(0);
  });

  it("keeps the Claude Code session of a queued webhook when its payload names another session", async () => {
    process.env.OMC_OFF_RECORD = "1";
    process.env.CLAUDE_CODE_SESSION_ID = "s-off";
    await sendWebhook({ enabled: true, url: receiver.url }, { ...payload(), sessionId: "run-1" });
    expect(queuedFiles()).toHaveLength(1);

    setOffRecord({ sessionId: "s-off", offRecord: true });
    receiver.status = 200;
    expect(await drainOutbox()).toMatchObject({ sent: 0, offRecord: 1 });
    expect(receiver.received).toHaveLength(0);
    expect(queuedFiles()).toHaveLength(0);
  });

  it("sends a queued delivery of another session while one session is off-record", async () => {
    process.env.OMC_OFF_RECORD = "1";
    setOffRecord({ sessionId: "s-off", offRecord: true });
    enqueueDelivery("off-2", { ...queuedInput(receiver.url), sessionIds: ["s-off"] });
    enqueueDelivery("on-2", { ...queuedInput(receiver.url), sessionIds: ["s-on"] });
    receiver.status = 200;

    expect(await drainOutbox()).toMatchObject({ sent: 1, offRecord: 1 });
    expect(receiver.received.map((item) => item.requestId)).toEqual(["on-2"]);
  });

  it("masks a stored secret in the queued copy of a failed delivery", async () => {
    secretStore.current = { literals: ["sk-stored-secret-7f3a9c"], notice: "", withheld: "" };
    await sendWebhook({ enabled: true, url: receiver.url }, { ...payload(), message: "key sk-stored-secret-7f3a9c" });

    const [file] = queuedFiles();
    expect(file).toBeDefined();
    const queued = readFileSync(join(outboxRoot(), file), "utf8");
    expect(queued).toContain("\"event\":\"session-idle\"");
    expect(queued).not.toContain("sk-stored-secret-7f3a9c");
  });

  it("sends a queued body with exactBody exactly as written, with no created_at or sent_at", async () => {
    receiver.status = 200;
    enqueueDelivery("exact-1", { ...queuedInput(receiver.url), exactBody: true, body: { text: "x" } });

    expect(await drainOutbox()).toMatchObject({ sent: 1 });
    expect(receiver.received[0].body).toBe('{"text":"x"}');
  });

  it("adds created_at and sent_at to a queued body without exactBody", async () => {
    receiver.status = 200;
    enqueueDelivery("plain-1", { ...queuedInput(receiver.url), body: { text: "x" } });

    expect(await drainOutbox()).toMatchObject({ sent: 1 });
    expect(JSON.parse(receiver.received[0].body)).toMatchObject({
      text: "x",
      created_at: expect.any(String),
      sent_at: expect.any(String),
    });
  });

  it("signs a queued exact body over its exact bytes", async () => {
    process.env.OMC_OUTBOX_TEST_SIGNING_KEY = "test-signing-key";
    try {
      enqueueDelivery("signed-1", {
        ...queuedInput(receiver.url),
        secretEnv: "OMC_OUTBOX_TEST_SIGNING_KEY",
        exactBody: true,
        body: { text: "x" },
      });
      const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));

      expect(await drainOutbox({ fetchImpl })).toMatchObject({ sent: 1 });
      const init = fetchImpl.mock.calls[0][1] as RequestInit;
      expect(init.body).toBe('{"text":"x"}');
      expect((init.headers as Record<string, string>)[SIGNATURE_HEADER]).toBe(
        signBody("test-signing-key", '{"text":"x"}'),
      );
    } finally {
      delete process.env.OMC_OUTBOX_TEST_SIGNING_KEY;
    }
  });

  it("resends a webhook body template exactly as the first attempt sent it", async () => {
    notificationConfig.current = {
      enabled: true,
      webhook: { enabled: true, url: receiver.url, bodyTemplate: { chat_id: 42, text: "{{message}}" } },
    };
    receiver.status = 503;
    await notify("session-idle", { sessionId: "s1" });
    expect(queuedFiles()).toHaveLength(1);

    receiver.status = 200;
    expect(await drainOutbox()).toMatchObject({ sent: 1, pending: 0 });
    expect(receiver.received).toHaveLength(2);
    expect(receiver.received[1].body).toBe(receiver.received[0].body);
    expect(receiver.received[1].body).not.toContain("created_at");
    expect(JSON.parse(receiver.received[1].body)).toMatchObject({ chat_id: 42 });
  });

  it("does not resend a webhook body template whose session became off-record, though the body has no session_id", async () => {
    process.env.OMC_OFF_RECORD = "1";
    notificationConfig.current = {
      enabled: true,
      webhook: { enabled: true, url: receiver.url, bodyTemplate: { text: "{{projectName}}" } },
    };
    receiver.status = 503;
    await notify("session-idle", { sessionId: "s-off" });
    expect(queuedFiles()).toHaveLength(1);

    setOffRecord({ sessionId: "s-off", offRecord: true });
    receiver.status = 200;
    expect(await drainOutbox()).toMatchObject({ sent: 0, offRecord: 1 });
    expect(receiver.received).toHaveLength(1);
    expect(queuedFiles()).toHaveLength(0);
  });

  it("writes no queue file when the secret store cannot be read", async () => {
    secretStore.current = { literals: [], notice: "the secret store cannot be read", withheld: "" };
    await sendWebhook({ enabled: true, url: receiver.url }, payload());
    expect(queuedFiles()).toHaveLength(0);
  });

  it("refuses relay flush from an off-record session and sends nothing", async () => {
    process.env.OMC_OFF_RECORD = "1";
    process.env.CLAUDE_CODE_SESSION_ID = "s-off";
    setOffRecord({ sessionId: "s-off", offRecord: true });
    enqueueDelivery("flush-off", { ...queuedInput(receiver.url), sessionIds: ["s-off"] });
    const fetchStub = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchStub);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      expect(await relayFlushCommand()).toBe(2);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("off-record"));
    } finally {
      errors.mockRestore();
    }
    expect(fetchStub).not.toHaveBeenCalled();
    expect(queuedFiles()).toHaveLength(1);
  });

  it("runs the CLI relay flush from the CLI and MCP bundles and imports the dist module elsewhere", () => {
    const bundle = join(home, "bridge", "cli.cjs");
    expect(flushChildArgs(pathToFileURL(bundle).href)).toEqual([bundle, "relay", "flush"]);

    const mcpBundle = join(home, "bridge", "mcp-server.cjs");
    expect(flushChildArgs(pathToFileURL(mcpBundle).href)).toEqual([bundle, "relay", "flush"]);

    const dist = join(home, "dist", "notifications", "outbox.js");
    const [flag, script] = flushChildArgs(pathToFileURL(dist).href);
    expect(flag).toBe("-e");
    expect(script).toContain(JSON.stringify(pathToFileURL(dist).href));
    expect(script).toContain("drainOutbox");
    expect(script).not.toContain("cli.cjs");
  });

  it("runs the chat worker with relay flush --chat-worker from the CLI bundles and imports chat-outbox elsewhere", () => {
    const bundle = join(home, "bridge", "cli.cjs");
    expect(flushChildArgs(pathToFileURL(bundle).href, true)).toEqual([bundle, "relay", "flush", "--chat-worker"]);

    const mcpBundle = join(home, "bridge", "mcp-server.cjs");
    expect(flushChildArgs(pathToFileURL(mcpBundle).href, true)).toEqual([bundle, "relay", "flush", "--chat-worker"]);

    const dist = join(home, "dist", "notifications", "outbox.js");
    const [flag, script] = flushChildArgs(pathToFileURL(dist).href, true);
    expect(flag).toBe("-e");
    expect(script).toContain(JSON.stringify(new URL("chat-outbox.js", pathToFileURL(dist)).href));
    expect(script).toContain("runChatOutbox");
    expect(script).not.toContain("drainOutbox");
    expect(script).not.toContain("cli.cjs");
  });
});
