/**
 * Delivery outbox (OMC_NOTIFY_OUTBOX=1): a failed webhook delivery is queued
 * as one file, drained later, and moved to corrupt/ or expired/ by the rules
 * of the outbox. With the switch off sendWebhook keeps its old behaviour and
 * creates no queue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainOutbox, outboxRoot } from "../outbox.js";
import { sendWebhook } from "../dispatcher.js";
import { notify } from "../index.js";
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
    home = mkdtempSync(join(tmpdir(), "omc-outbox-"));
    previousHome = process.env.OMC_HOME;
    previousSwitch = process.env.OMC_NOTIFY_OUTBOX;
    previousWebhook = process.env.OMC_WEBHOOK;
    process.env.OMC_HOME = home;
    process.env.OMC_NOTIFY_OUTBOX = "1";
    // The webhook platform sends only while its OMC_* switch is set (getEnabledPlatforms).
    process.env.OMC_WEBHOOK = "1";
    receiver = await startReceiver();
    notificationConfig.current = { enabled: true, webhook: { enabled: true, url: receiver.url } };
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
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

  it("moves a delivery the receiver rejects with 400 to corrupt/", async () => {
    await notify("session-idle", { sessionId: "s1" });
    receiver.status = 400;

    const report = await drainOutbox();

    expect(report.corrupt).toBe(1);
    expect(queuedFiles()).toHaveLength(0);
    expect(readdirSync(join(outboxRoot(), "corrupt"))).toHaveLength(1);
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
});
