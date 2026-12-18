/**
 * Relay receiver (omc relay serve): a delivery needs a valid HMAC signature and a
 * sent_at inside the window; a valid one is acknowledged after the record is
 * written, and a repeat with the same X-Request-ID is a duplicate.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayServer } from "../server.js";
import { queryLedger } from "../../notifications/ledger.js";
import { relayServeCommand } from "../../cli/commands/relay.js";

const SECRET = "s3";
const MINUTE_MS = 60 * 1000;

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
    server = createRelayServer({ secret: SECRET, now: () => now, storeObservation: () => {} });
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
    const raw = JSON.stringify({ session_id: "s1", sent_at: new Date(now).toISOString() });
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

  it("refuses to start without a secret, and with a host that needs one", async () => {
    expect(await relayServeCommand({ host: "0.0.0.0", port: 0 }, {})).toBe(1);
    expect(await relayServeCommand({ host: "0.0.0.0", port: 0, secretEnv: "OMC_TEST_UNSET_RELAY_SECRET" }, {})).toBe(1);
  });
});
