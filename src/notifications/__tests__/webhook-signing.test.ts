/**
 * Webhook signing and URL rules (OMC_NOTIFY_OUTBOX=1): the signature is HMAC-SHA256
 * over the exact body bytes and is checked with the factory listener's verifier,
 * the secret comes from the variable named by secretEnv, and plain http is allowed
 * only for a loopback literal and only with the switch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifySignature } from "../../lib/hmac-signature.js";
import { sendWebhook } from "../dispatcher.js";
import type { NotificationPayload } from "../types.js";

function payload(): NotificationPayload {
  return {
    event: "session-idle",
    sessionId: "s1",
    message: "idle",
    timestamp: new Date().toISOString(),
  };
}

interface Receiver {
  url: string;
  server: Server;
  received: Array<{ body: string; signature: string | undefined }>;
}

async function startReceiver(): Promise<Receiver> {
  const receiver: Receiver = { url: "", server: createServer(), received: [] };
  receiver.server.on("request", (req: IncomingMessage, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      receiver.received.push({ body, signature: req.headers["x-hub-signature-256"] as string | undefined });
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => receiver.server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = receiver.server.address() as AddressInfo;
  receiver.url = `http://127.0.0.1:${port}/x`;
  return receiver;
}

describe("webhook signing and URL rules", () => {
  let home: string;
  let receiver: Receiver;
  let previousHome: string | undefined;
  let previousSwitch: string | undefined;
  let previousSecret: string | undefined;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "omc-signing-"));
    previousHome = process.env.OMC_HOME;
    previousSwitch = process.env.OMC_NOTIFY_OUTBOX;
    previousSecret = process.env.S;
    process.env.OMC_HOME = home;
    process.env.OMC_NOTIFY_OUTBOX = "1";
    process.env.S = "s3";
    receiver = await startReceiver();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    receiver.server.closeAllConnections();
    await new Promise<void>((resolve) => receiver.server.close(() => resolve()));
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    if (previousSwitch === undefined) delete process.env.OMC_NOTIFY_OUTBOX;
    else process.env.OMC_NOTIFY_OUTBOX = previousSwitch;
    if (previousSecret === undefined) delete process.env.S;
    else process.env.S = previousSecret;
    rmSync(home, { recursive: true, force: true });
  });

  it("signs the exact body bytes with the secret named by secretEnv, and a changed byte fails", async () => {
    const result = await sendWebhook({ enabled: true, url: receiver.url, secretEnv: "S" }, payload());

    expect(result).toEqual({ platform: "webhook", success: true });
    const { body, signature } = receiver.received[0];
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature("s3", body, signature)).toBe(true);
    expect(body).toContain('"session_id":"s1"');
    expect(verifySignature("s3", body.replace('"s1"', '"s2"'), signature)).toBe(false);
  });

  it("signs a body that carries sent_at, the signed timestamp", async () => {
    await sendWebhook({ enabled: true, url: receiver.url, secretEnv: "S" }, payload());

    const sentAt = JSON.parse(receiver.received[0].body).sent_at;
    expect(typeof sentAt).toBe("string");
    expect(Number.isFinite(Date.parse(sentAt))).toBe(true);
  });

  it("fails without sending when the named secret is not set", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendWebhook({ enabled: true, url: receiver.url, secretEnv: "OMC_TEST_UNSET_SECRET" }, payload());

    expect(result.success).toBe(false);
    expect(result.error).toBe("Signing secret is not set");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects plain http to a private address", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendWebhook({ enabled: true, url: "http://10.0.0.5/x" }, payload());

    expect(result).toEqual({ platform: "webhook", success: false, error: "Invalid URL (HTTPS required)" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts plain http to the loopback literal only with the switch", async () => {
    const withSwitch = await sendWebhook({ enabled: true, url: receiver.url }, payload());
    expect(withSwitch.success).toBe(true);

    delete process.env.OMC_NOTIFY_OUTBOX;
    const withoutSwitch = await sendWebhook({ enabled: true, url: receiver.url }, payload());
    expect(withoutSwitch).toEqual({ platform: "webhook", success: false, error: "Invalid URL (HTTPS required)" });
  });
});
