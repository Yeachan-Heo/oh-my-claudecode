/**
 * Relay connector HTTP surface: one-time enrollment, bearer auth, capabilities, send with idempotency, the 25 MB upload
 * limit checked before anything is sent, and the inbound buffer read. The platform senders are test stand-ins; the
 * connector is the only place that holds the platform tokens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createRelayConnector, RELAY_UPLOAD_MAX_BYTES, type ConnectorSenders, type RelayConnector } from "../connector.js";

const TELEGRAM = { enabled: true, botToken: "111:secret-token", chatId: "42" };

let dir: string;
let connector: RelayConnector | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-connector-"));
});

afterEach(async () => {
  await connector?.stop();
  connector = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function fakeSenders() {
  const telegram = vi.fn(async (_config: unknown, input: { text: string; buttons?: unknown[] }) => ({
    platform: "telegram",
    success: true,
    messageId: "77",
    echo: input.text,
  }));
  const telegramDocument = vi.fn(async (_config: unknown, input: { filePath: string; fileName: string }) => ({
    platform: "telegram",
    success: true,
    messageId: "78",
    echo: input.fileName,
  }));
  const senders = {
    telegram,
    telegramDocument,
    discord: vi.fn(async () => ({ platform: "discord-bot", success: true, messageId: "5" })),
    slack: vi.fn(async () => ({ platform: "slack-bot", success: true, messageId: "6" })),
  } as unknown as ConnectorSenders;
  return { senders, telegram, telegramDocument };
}

async function start(options: { enrollToken?: string; senders?: ConnectorSenders } = {}) {
  const { senders } = fakeSenders();
  connector = await createRelayConnector({
    platforms: { telegram: TELEGRAM },
    stateDir: dir,
    enrollToken: options.enrollToken,
    senders: options.senders ?? senders,
  });
  await connector.listen("127.0.0.1", 0);
  const port = (connector.server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, connector };
}

async function enroll(base: string, token: string): Promise<Response> {
  return fetch(`${base}/relay/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

describe("enrollment", () => {
  it("returns the secret once for a valid token, then refuses the same token and leaves the file unchanged", async () => {
    const { base } = await start({ enrollToken: "one-time-token" });
    const first = await enroll(base, "one-time-token");
    expect(first.status).toBe(200);
    const { secret } = (await first.json()) as { secret: string };
    expect(secret).toMatch(/^[0-9a-f]{64}$/);

    const secretFile = join(dir, "connector-secret.json");
    const before = readFileSync(secretFile, "utf-8");
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);

    const second = await enroll(base, "one-time-token");
    expect(second.status).toBe(403);
    expect(readFileSync(secretFile, "utf-8")).toBe(before);
  });

  it("refuses a wrong token", async () => {
    const { base } = await start({ enrollToken: "right" });
    expect((await enroll(base, "wrong")).status).toBe(403);
  });

  it.each(["", "   "])("never opens enrollment for a blank configured token (%j)", async (blank) => {
    const { base } = await start({ enrollToken: blank });
    expect((await enroll(base, blank)).status).toBe(403);
    expect((await enroll(base, "")).status).toBe(403);
  });

  it("refuses the enrollment token again after a restart, once the secret is stored", async () => {
    const { base } = await start({ enrollToken: "tok" });
    expect((await enroll(base, "tok")).status).toBe(200);
    await connector?.stop();
    const { base: restarted } = await start({ enrollToken: "tok" });
    expect((await enroll(restarted, "tok")).status).toBe(403);
  });
});

describe("bearer auth", () => {
  it("answers 401 without the enrolled secret and accepts it after enrollment", async () => {
    const { base } = await start({ enrollToken: "tok" });
    const body = JSON.stringify({ platform: "telegram", target: "", text: "hi", idempotency_key: "k0" });
    const anonymous = await fetch(`${base}/relay/send`, { method: "POST", body });
    expect(anonymous.status).toBe(401);

    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const wrong = await fetch(`${base}/relay/send`, { method: "POST", headers: { Authorization: "Bearer nope" }, body });
    expect(wrong.status).toBe(401);
    const ok = await fetch(`${base}/relay/send`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body });
    expect(ok.status).toBe(200);
  });

  it("keeps the enrolled secret across a restart of the connector", async () => {
    const { base } = await start({ enrollToken: "tok" });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    await connector?.stop();
    const { senders } = fakeSenders();
    connector = await createRelayConnector({ platforms: { telegram: TELEGRAM }, stateDir: dir, senders });
    await connector.listen("127.0.0.1", 0);
    const restarted = `http://127.0.0.1:${(connector.server.address() as AddressInfo).port}`;
    const response = await fetch(`${restarted}/relay/capabilities`, { headers: { Authorization: `Bearer ${secret}` } });
    expect(response.status).toBe(200);
  });
});

describe("capabilities and send", () => {
  it("advertises send, buttons and upload for a configured Telegram platform", async () => {
    const { base } = await start({ enrollToken: "tok" });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const response = await fetch(`${base}/relay/capabilities`, { headers: { Authorization: `Bearer ${secret}` } });
    const body = (await response.json()) as { supported_ops: string[] };
    expect(body.supported_ops).toEqual(["send", "buttons", "upload"]);
  });

  it("sends through the platform sender with its own token, passes buttons, and answers a repeat from the first result", async () => {
    const { senders, telegram } = fakeSenders();
    const { base } = await start({ enrollToken: "tok", senders });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const send = (key: string) =>
      fetch(`${base}/relay/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({
          platform: "telegram",
          target: "",
          text: "Approve?",
          idempotency_key: key,
          buttons: [
            { text: "Approve", data: "approve" },
            { text: "Deny", data: "deny" },
          ],
        }),
      });
    const first = await send("key-a");
    expect(await first.json()).toMatchObject({ success: true, message_id: "77" });
    const repeat = await send("key-a");
    expect(await repeat.json()).toMatchObject({ success: true, message_id: "77" });
    expect(telegram).toHaveBeenCalledTimes(1);
    const [config, input] = telegram.mock.calls[0] as unknown as [{ botToken: string; chatId: string }, { text: string; buttons: unknown[] }];
    expect(config.botToken).toBe(TELEGRAM.botToken);
    expect(config.chatId).toBe("42");
    expect(input.text).toBe("Approve?");
    expect(input.buttons).toHaveLength(2);
  });
});

describe("upload", () => {
  it("refuses a 26 MB file before sending it anywhere", async () => {
    const { senders, telegramDocument } = fakeSenders();
    const { base } = await start({ enrollToken: "tok", senders });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const big = Buffer.alloc(26 * 1024 * 1024);
    const response = await fetch(`${base}/relay/upload?platform=telegram&name=big.bin`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body: big,
    });
    expect(response.status).toBe(413);
    expect(telegramDocument).not.toHaveBeenCalled();
    expect(RELAY_UPLOAD_MAX_BYTES).toBe(25 * 1024 * 1024);
  });

  it("streams a small file to the Telegram document sender", async () => {
    const { senders, telegramDocument } = fakeSenders();
    const { base } = await start({ enrollToken: "tok", senders });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const file = join(dir, "source.txt");
    writeFileSync(file, "hello");
    const response = await fetch(`${base}/relay/upload?platform=telegram&name=note.txt&caption=hi`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body: readFileSync(file),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, message_id: "78" });
    expect(telegramDocument).toHaveBeenCalledTimes(1);
    const [, input] = telegramDocument.mock.calls[0] as unknown as [unknown, { filePath: string; fileName: string; caption?: string }];
    expect(input.fileName).toBe("note.txt");
    expect(input.caption).toBe("hi");
  });
});

describe("inbound", () => {
  it("returns buffered records after the given sequence number", async () => {
    const { base, connector: running } = await start({ enrollToken: "tok" });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    running.buffer.append({ platform: "telegram", chat: "42", reply_to_message_id: "77", sender: "alice", sender_id: "7", text: "yes" });
    const response = await fetch(`${base}/relay/inbound?after=0&wait=0`, { headers: { Authorization: `Bearer ${secret}` } });
    const body = (await response.json()) as { messages: Array<{ seq: number; text: string }>; buffer: string };
    expect(body.messages.map((message) => [message.seq, message.text])).toEqual([[1, "yes"]]);
    expect(body.buffer).toBe(running.buffer.id);
  });
});
