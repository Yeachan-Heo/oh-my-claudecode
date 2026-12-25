/**
 * Relay receiver (omc relay serve): a delivery needs a valid HMAC signature and a
 * sent_at inside the window; a valid one is acknowledged after the record is
 * written, and a repeat with the same X-Request-ID is a duplicate.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { request, type ClientRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayServer } from "../server.js";
import { appendEvent as appendLedgerEvent, queryLedger } from "../../notifications/ledger.js";
import { relayServeCommand } from "../../cli/commands/relay.js";

const SECRET = "s3";
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function sign(raw: string, secret: string = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;
}

function post(
  port: number,
  raw: string,
  headers: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/ingest",
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw), ...headers },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          data += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(data) as Record<string, unknown> }));
      },
    );
    req.on("error", reject);
    req.end(raw);
  });
}

/** A delivery body: created_at is set once by the sender, sent_at on every attempt. */
function delivery(sentAt: number, createdAt: number = sentAt, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "s1",
    created_at: new Date(createdAt).toISOString(),
    sent_at: new Date(sentAt).toISOString(),
    ...extra,
  });
}

/** A delivery whose body stops short: the request stays open until the test destroys it. */
function startPartialDelivery(port: number, partial: string, length: number): ClientRequest {
  const req = request({
    host: "127.0.0.1",
    port,
    path: "/ingest",
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": length },
  });
  req.on("error", () => undefined);
  req.write(partial);
  return req;
}

function receivedRows(): number {
  return queryLedger({ event: "received", limit: 200 }).length;
}

describe("relay receiver", () => {
  let home: string;
  let server: Server;
  let port: number;
  let now: number;
  let previousHome: string | undefined;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "omc-relay-"));
    previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = home;
    now = Date.now();
    server = createRelayServer({ secret: SECRET, now: () => now });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("answers 401 and writes nothing for a bad signature", async () => {
    const raw = JSON.stringify({ session_id: "s1", sent_at: new Date(now).toISOString() });

    const response = await post(port, raw, {
      "X-Hub-Signature-256": sign(raw, "wrong"),
      "X-Request-ID": "req-bad",
    });

    expect(response.status).toBe(401);
    expect(receivedRows()).toBe(0);
  });

  it("acks a valid signature after one row is written, and a repeat with the same X-Request-ID is a duplicate", async () => {
    const raw = delivery(now);
    const headers = { "X-Hub-Signature-256": sign(raw), "X-Request-ID": "req-good" };

    const first = await post(port, raw, headers);
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ ack: "req-good" });
    expect(receivedRows()).toBe(1);

    const repeat = await post(port, raw, headers);
    expect(repeat.status).toBe(200);
    expect(repeat.json).toEqual({ ack: "req-good", duplicate: true });
    expect(receivedRows()).toBe(1);
  });

  it("answers 401 for a signed sent_at older than the window", async () => {
    const raw = JSON.stringify({ session_id: "s1", sent_at: new Date(now - 10 * MINUTE_MS).toISOString() });

    const response = await post(port, raw, { "X-Hub-Signature-256": sign(raw), "X-Request-ID": "req-stale" });

    expect(response.status).toBe(401);
    expect(receivedRows()).toBe(0);
  });

  it("compacts ledger segments older than seven days after an accepted delivery, at most once an hour", async () => {
    const ledger = join(home, "state", "event-ledger");
    const oldDay = new Date(now - 10 * DAY_MS).toISOString().slice(0, 10);
    const oldRaw = join(ledger, "raw", `events-${oldDay}.jsonl`);
    const oldSummary = join(ledger, "summaries", `events-${oldDay}.jsonl`);
    const seedOld = (eventId: string) =>
      appendLedgerEvent("session-idle", { sessionId: "old", eventId, timestamp: new Date(now - 10 * DAY_MS).toISOString() });
    const deliver = (requestId: string) => {
      const raw = delivery(now);
      return post(port, raw, { "X-Hub-Signature-256": sign(raw), "X-Request-ID": requestId });
    };

    await seedOld("old-1");
    expect((await deliver("req-compact-1")).status).toBe(200);
    expect(existsSync(oldRaw)).toBe(false);
    expect(existsSync(oldSummary)).toBe(true);

    await seedOld("old-2");
    expect((await deliver("req-compact-2")).status).toBe(200);
    expect(existsSync(oldRaw)).toBe(true);

    now += 61 * MINUTE_MS;
    expect((await deliver("req-compact-3")).status).toBe(200);
    expect(existsSync(oldRaw)).toBe(false);
  });

  it("answers 400 and writes nothing for a delivery without created_at", async () => {
    const raw = JSON.stringify({ session_id: "s1", sent_at: new Date(now).toISOString() });

    const response = await post(port, raw, { "X-Hub-Signature-256": sign(raw), "X-Request-ID": "req-no-created" });

    expect(response.status).toBe(400);
    expect(receivedRows()).toBe(0);
  });

  it("files a repeat under the day of its created_at, so a retry on another day is a duplicate", async () => {
    const first = delivery(now);
    const headersFor = (raw: string) => ({ "X-Hub-Signature-256": sign(raw), "X-Request-ID": "req-day" });
    expect((await post(port, first, headersFor(first))).json).toEqual({ ack: "req-day" });

    now += 2 * DAY_MS;
    const retry = delivery(now, now - 2 * DAY_MS);
    const repeat = await post(port, retry, headersFor(retry));

    expect(repeat.status).toBe(200);
    expect(repeat.json).toEqual({ ack: "req-day", duplicate: true });
    expect(receivedRows()).toBe(1);
  });

  it("refuses an observation delivery with a reason and stores nothing", async () => {
    const raw = delivery(now, now, {
      kind: "observation",
      event: { session: "s1", ts: now, tool: "Bash", paths: null, command: null, exit_code: null, result_tail: "" },
    });

    const response = await post(port, raw, { "X-Hub-Signature-256": sign(raw), "X-Request-ID": "req-obs" });

    expect(response.status).toBe(422);
    expect(String(response.json.error)).toContain("observation");
    expect(receivedRows()).toBe(0);
  });

  it("does not hold up another delivery while a body is still arriving", async () => {
    const raw = delivery(now);
    const started = new Promise<void>((resolve) => server.once("request", () => resolve()));
    const slow = startPartialDelivery(port, raw.slice(0, 10), Buffer.byteLength(raw));
    await started;

    const other = delivery(now);
    const response = await post(port, other, { "X-Hub-Signature-256": sign(other), "X-Request-ID": "req-other" });
    slow.destroy();

    expect(response.status).toBe(200);
    expect(response.json).toEqual({ ack: "req-other" });
  });

  it("answers the next delivery after a sender abandons a body it half sent", async () => {
    const raw = delivery(now);
    const started = new Promise<void>((resolve) => server.once("request", () => resolve()));
    const abandoned = startPartialDelivery(port, raw.slice(0, 10), Buffer.byteLength(raw));
    await started;
    abandoned.destroy();

    const next = delivery(now);
    const response = await post(port, next, { "X-Hub-Signature-256": sign(next), "X-Request-ID": "req-next" });

    expect(response.status).toBe(200);
    expect(response.json).toEqual({ ack: "req-next" });
  });

  it("answers 408 when a body does not finish within the body timeout", async () => {
    const slowServer = createRelayServer({ secret: SECRET, now: () => now, bodyTimeoutMs: 50 });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", () => resolve()));
    const raw = delivery(now);
    const req = startPartialDelivery((slowServer.address() as AddressInfo).port, raw.slice(0, 10), Buffer.byteLength(raw));
    const status = await new Promise<number>((resolve) =>
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }),
    );

    slowServer.closeAllConnections();
    await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    expect(status).toBe(408);
    expect(receivedRows()).toBe(0);
  });

  it("refuses to start without a secret, and with a host that needs one", async () => {
    expect(await relayServeCommand({ host: "0.0.0.0", port: 0 }, {})).toBe(1);
    expect(await relayServeCommand({ host: "0.0.0.0", port: 0, secretEnv: "OMC_TEST_UNSET_RELAY_SECRET" }, {})).toBe(1);
  });
});
