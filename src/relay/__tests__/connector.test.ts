/**
 * Relay connector HTTP surface: one-time enrollment, bearer auth, capabilities, send with idempotency, a target that must be the connector's own chat, and the inbound buffer read. The platform senders are test stand-ins; the
 * connector is the only place that holds the platform tokens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { createRelayConnector, type ConnectorPlatforms, type ConnectorSenders, type RelayConnector } from "../connector.js";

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
  const senders = {
    telegram,
    discord: vi.fn(async () => ({ platform: "discord-bot", success: true, messageId: "5" })),
    slack: vi.fn(async () => ({ platform: "slack-bot", success: true, messageId: "6" })),
  } as unknown as ConnectorSenders;
  return { senders, telegram };
}

async function start(options: { enrollToken?: string; senders?: ConnectorSenders; platforms?: ConnectorPlatforms } = {}) {
  const { senders } = fakeSenders();
  connector = await createRelayConnector({
    platforms: options.platforms ?? { telegram: TELEGRAM },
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
  it("advertises send and buttons for a configured Telegram platform", async () => {
    const { base } = await start({ enrollToken: "tok" });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const response = await fetch(`${base}/relay/capabilities`, { headers: { Authorization: `Bearer ${secret}` } });
    const body = (await response.json()) as { supported_ops: string[] };
    expect(body.supported_ops).toEqual(["send", "buttons"]);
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

describe("reply target", () => {
  it("sends to the connector's own chat and refuses another chat before any send", async () => {
    const { senders, telegram } = fakeSenders();
    const { base } = await start({ enrollToken: "tok", senders });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const send = (target: string, key: string) =>
      fetch(`${base}/relay/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ platform: "telegram", target, text: "hi", idempotency_key: key }),
      });
    const other = await send("999", "key-other");
    expect(other.status).toBe(400);
    expect(telegram).not.toHaveBeenCalled();
    const own = await send("42", "key-own");
    expect(own.status).toBe(200);
    expect(telegram).toHaveBeenCalledTimes(1);
  });
});

describe("reply target per chat platform", () => {
  const sendTo = (base: string, secret: string, platform: string, target: string, key: string) =>
    fetch(`${base}/relay/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ platform, target, text: "hi", idempotency_key: key }),
    });
  const chatSenders = () => {
    const discord = vi.fn(async () => ({ platform: "discord-bot", success: true, messageId: "5" }));
    const slack = vi.fn(async () => ({ platform: "slack-bot", success: true, messageId: "6" }));
    return { discord, slack, senders: { telegram: vi.fn(), discord, slack } as unknown as ConnectorSenders };
  };

  it("sends to the connector's own Discord or Slack channel and refuses another channel before any send", async () => {
    const { discord, slack, senders } = chatSenders();
    const { base } = await start({
      enrollToken: "tok",
      senders,
      platforms: {
        discord: { enabled: true, botToken: ["bot", "x"].join("-"), channelId: "c1" },
        slack: { enabled: true, botToken: ["xoxb", "x"].join("-"), channelId: "C1" },
      },
    });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    expect((await sendTo(base, secret, "discord", "999", "d-other")).status).toBe(400);
    expect((await sendTo(base, secret, "slack", "C9", "s-other")).status).toBe(400);
    expect(discord).not.toHaveBeenCalled();
    expect(slack).not.toHaveBeenCalled();
    expect((await sendTo(base, secret, "discord", "c1", "d-own")).status).toBe(200);
    expect((await sendTo(base, secret, "slack", "", "s-own")).status).toBe(200);
    expect(discord).toHaveBeenCalledTimes(1);
    expect(slack).toHaveBeenCalledTimes(1);
  });

  it("refuses a Discord or Slack send when the connector has no channel set", async () => {
    const { discord, slack, senders } = chatSenders();
    const { base } = await start({
      enrollToken: "tok",
      senders,
      platforms: {
        discord: { enabled: true, botToken: ["bot", "x"].join("-") },
        slack: { enabled: true, botToken: ["xoxb", "x"].join("-") },
      },
    });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    expect((await sendTo(base, secret, "discord", "", "d-none")).status).toBe(400);
    expect((await sendTo(base, secret, "slack", "", "s-none")).status).toBe(400);
    expect(discord).not.toHaveBeenCalled();
    expect(slack).not.toHaveBeenCalled();
  });
});

describe("concurrent retry", () => {
  const sendWithKey = (base: string, secret: string, key: string) =>
    fetch(`${base}/relay/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ platform: "telegram", target: "", text: "Session is idle", idempotency_key: key }),
    });

  it("answers a retry that arrives while the first send of its key still runs, without sending again", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const telegram = vi.fn(async () => {
      await gate;
      return { platform: "telegram", success: true, messageId: "11" };
    });
    const senders = { telegram, discord: vi.fn(), slack: vi.fn() } as unknown as ConnectorSenders;
    const { base } = await start({ enrollToken: "tok", senders });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    const first = sendWithKey(base, secret, "slow-1");
    await vi.waitFor(() => expect(telegram).toHaveBeenCalledTimes(1));
    // The retry comes while the platform still holds the first send.
    const retry = sendWithKey(base, secret, "slow-1");
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    expect(await (await first).json()).toMatchObject({ success: true, message_id: "11" });
    expect(await (await retry).json()).toMatchObject({ success: true, message_id: "11" });
    expect(telegram).toHaveBeenCalledTimes(1);
  });

  it("sends again after a failed send of the same key", async () => {
    const telegram = vi
      .fn()
      .mockResolvedValueOnce({ platform: "telegram", success: false, error: "platform refused" })
      .mockResolvedValueOnce({ platform: "telegram", success: true, messageId: "12" });
    const senders = { telegram, discord: vi.fn(), slack: vi.fn() } as unknown as ConnectorSenders;
    const { base } = await start({ enrollToken: "tok", senders });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    expect((await sendWithKey(base, secret, "retry-1")).status).toBe(502);
    expect(await (await sendWithKey(base, secret, "retry-1")).json()).toMatchObject({ success: true, message_id: "12" });
    expect(telegram).toHaveBeenCalledTimes(2);
  });

  it("sends again after the sender throws for the same key, and does not keep the rejected send", async () => {
    const telegram = vi
      .fn()
      .mockRejectedValueOnce(new Error("platform unreachable"))
      .mockResolvedValueOnce({ platform: "telegram", success: true, messageId: "13" });
    const senders = { telegram, discord: vi.fn(), slack: vi.fn() } as unknown as ConnectorSenders;
    const { base } = await start({ enrollToken: "tok", senders });
    const { secret } = (await (await enroll(base, "tok")).json()) as { secret: string };
    expect((await sendWithKey(base, secret, "throw-1")).status).toBe(500);
    expect(await (await sendWithKey(base, secret, "throw-1")).json()).toMatchObject({ success: true, message_id: "13" });
    expect(telegram).toHaveBeenCalledTimes(2);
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

describe("request bodies that are not objects", () => {
  it.each(["null", "[]", "7"])("answers 400 to a %s body on enroll and on send", async (body) => {
    const { base } = await start({ enrollToken: "one-time" });
    const post = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    expect((await post("/relay/enroll")).status).toBe(400);
    const { secret } = (await (await enroll(base, "one-time")).json()) as { secret: string };
    expect((await post("/relay/send", { authorization: `Bearer ${secret}` })).status).toBe(400);
  });
});

describe("relay probe URL check", () => {
  it.each(["http://127.attacker.example", "http://127.0.0.1.evil.example"])("refuses plain http to %s", (url) => {
    const secretFile = join(dir, "secret.json");
    writeFileSync(secretFile, JSON.stringify({ secret: "probe-secret" }));
    const run = spawnSync(process.execPath, [join(process.cwd(), "scripts/relay-probe.mjs"), url, secretFile], { encoding: "utf-8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("must be https");
  });
});
