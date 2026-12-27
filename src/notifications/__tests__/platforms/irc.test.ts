import { mkdtempSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { decideAdapterMessage, senderAllowed, type AdapterInboundContext } from "../../platforms/inbound.js";
import {
  IRC_MAX_PRIVMSG_BYTES,
  IRC_MAX_PRIVMSG_LINES,
  ircSettings,
  parseIrcLine,
  runIrcInbound,
  sendIrc,
  splitForIrc,
} from "../../platforms/irc.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "hello",
  timestamp: "2026-12-18T00:00:00.000Z",
};

interface IrcStub {
  port: number;
  /** Every line the clients sent, in order, without CRLF. */
  lines: string[];
  /** Write one line from the stub to the most recent client. */
  push(line: string): void;
  close(): Promise<void>;
}

/** A loopback IRC server: answers NICK and USER with 001, echoes JOIN unless told not to. */
async function startIrcStub(
  options: { echoJoin?: boolean; closeAtOnce?: boolean; takenNick?: string; refuseJoin?: boolean; answerPing?: boolean; accountTag?: boolean; refuseFirstJoin?: boolean; nickLimit?: number; refuseMessages?: boolean } = {},
): Promise<IrcStub> {
  const lines: string[] = [];
  const sockets: Socket[] = [];
  let joins = 0;
  let current: Socket | undefined;
  const server = createServer((socket) => {
    current = socket;
    sockets.push(socket);
    socket.on("error", () => {});
    if (options.closeAtOnce) {
      socket.end();
      return;
    }
    let buffered = "";
    let nick = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      let end = buffered.indexOf("\r\n");
      while (end >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        end = buffered.indexOf("\r\n");
        lines.push(line);
        const [command, ...rest] = line.split(" ");
        if (command === "NICK") {
          nick = rest[0].slice(0, options.nickLimit);
          if (nick === options.takenNick) socket.write(`:irc.test 433 * ${nick} :Nickname is already in use\r\n`);
        }
        if (command === "USER" && nick !== options.takenNick) socket.write(`:irc.test 001 ${nick} :Welcome\r\n`);
        if (command === "JOIN") joins += 1;
        if (command === "JOIN" && (options.refuseJoin || (options.refuseFirstJoin && joins === 1))) {
          socket.write(`:irc.test 473 ${nick} ${rest[0]} :Cannot join channel (+i)\r\n`);
        }
        else if (command === "JOIN" && (options.echoJoin ?? true)) socket.write(`:${nick}!u@irc.test JOIN ${rest[0]}\r\n`);
        if (command === "PRIVMSG" && options.refuseMessages && rest[0] === "#omc") {
          socket.write(`:irc.test 404 ${nick} #omc :Cannot send to channel\r\n`);
        }
        if (command === "CAP" && options.accountTag && rest[0] === "REQ") socket.write(":irc.test CAP * ACK :account-tag\r\n");
        if (command === "PING" && options.answerPing !== false) socket.write(`:irc.test PONG irc.test ${rest[0]}\r\n`);
        if (command === "QUIT") socket.end();
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    lines,
    push: (line) => current?.write(`${line}\r\n`),
    close: () =>
      new Promise<void>((resolve) => {
        // Every connection is destroyed: server.close() waits for all of them, not only the latest.
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function ircEnv(port: number, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    OMC_IRC_SERVER: "127.0.0.1",
    OMC_IRC_PORT: String(port),
    OMC_IRC_TLS: "0",
    OMC_IRC_CHANNEL: "#omc",
    OMC_IRC_NICK: "omc",
    ...extra,
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("irc settings and lines", () => {
  it("needs a server, a channel and a nick; TLS on 6697 by default, plain on 6667 when OMC_IRC_TLS=0", () => {
    expect(ircSettings({ OMC_IRC_CHANNEL: "#omc", OMC_IRC_NICK: "omc" })).toBeNull();
    expect(ircSettings({ OMC_IRC_SERVER: "irc.example", OMC_IRC_NICK: "omc" })).toBeNull();
    expect(ircSettings({ OMC_IRC_SERVER: "irc.example", OMC_IRC_CHANNEL: "#omc" })).toBeNull();

    const secure = ircSettings({ OMC_IRC_SERVER: "irc.example", OMC_IRC_CHANNEL: "#omc, #ops", OMC_IRC_NICK: "omc" });
    expect(secure).toMatchObject({ server: "irc.example", port: 6697, tls: true, channels: ["#omc", "#ops"] });

    const plain = ircSettings({ OMC_IRC_SERVER: "irc.example", OMC_IRC_CHANNEL: "#omc", OMC_IRC_NICK: "omc", OMC_IRC_TLS: "0" });
    expect(plain).toMatchObject({ port: 6667, tls: false });
  });

  it("splits a 1000 byte text into lines of at most 450 bytes without losing text", () => {
    const text = "a".repeat(1000);
    const parts = splitForIrc(text);
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(IRC_MAX_PRIVMSG_BYTES);
    expect(parts.join("")).toBe(text);
  });

  it("never splits a character in half", () => {
    const text = "é".repeat(300);
    const parts = splitForIrc(text);
    for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(IRC_MAX_PRIVMSG_BYTES);
    expect(parts.join("")).toBe(text);
  });

  it("turns newlines into separate lines and drops empty ones", () => {
    expect(splitForIrc("a\n\nb\r\nc")).toEqual(["a", "b", "c"]);
  });

  it("parses prefix, command and trailing parameter", () => {
    expect(parseIrcLine(":alice!a@h PRIVMSG #omc :hi there")).toEqual({
      prefix: "alice!a@h",
      command: "PRIVMSG",
      params: ["#omc", "hi there"],
    });
    expect(parseIrcLine("PING :x")).toEqual({ prefix: undefined, command: "PING", params: ["x"] });
  });
});

describe("irc inbound", () => {
  it("joins the channel after 001, answers PING, and passes channel messages to the sender gate", async () => {
    const stub = await startIrcStub();
    const pairingFile = join(mkdtempSync(join(tmpdir(), "irc-test-")), "allow.json");
    const env = ircEnv(stub.port, { OMC_IRC_ALLOWED_USERS: "alice" });
    const controller = new AbortController();
    const decisions: string[] = [];
    const context: AdapterInboundContext = {
      routes: [],
      allowed: (platform, senderId) => senderAllowed(platform, senderId, env, pairingFile),
      firstSeen: () => true,
      lookupReply: () => null,
      paneOfSession: () => undefined,
    };
    const onMessage = (message: InboundMessage) => {
      expect(message.platform).toBe("irc");
      expect(message.chat).toBe("#omc");
      decisions.push(`${message.senderId}:${decideAdapterMessage(message, context).action}`);
      if (decisions.length === 2) controller.abort();
    };

    const run = runIrcInbound({ settings: ircSettings(env)!, onMessage, signal: controller.signal, log: vi.fn() });
    await waitFor(() => stub.lines.includes("JOIN #omc"));
    stub.push("PING :x");
    await waitFor(() => stub.lines.includes("PONG :x"));
    stub.push(":bob!b@h PRIVMSG #omc :hello");
    stub.push(":alice!a@h PRIVMSG #omc :hi there");
    await run;
    await stub.close();

    expect(decisions).toEqual(["bob:drop", "alice:none"]);
  });

  it("gives every received line its own message id, so a repeated text is not dropped as a duplicate", async () => {
    const stub = await startIrcStub();
    const controller = new AbortController();
    const ids: string[] = [];
    const run = runIrcInbound({
      settings: ircSettings(ircEnv(stub.port))!,
      onMessage: (message) => {
        ids.push(message.messageId);
        if (ids.length === 2) controller.abort();
      },
      signal: controller.signal,
      log: vi.fn(),
    });
    await waitFor(() => stub.lines.includes("JOIN #omc"));
    stub.push(":alice!a@h PRIVMSG #omc :continue");
    stub.push(":alice!a@h PRIVMSG #omc :continue");
    await run;
    await stub.close();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("keeps the growing pause when the server closes each connection at once", async () => {
    const stub = await startIrcStub({ closeAtOnce: true });
    const controller = new AbortController();
    const pauses: number[] = [];
    await runIrcInbound({
      settings: ircSettings(ircEnv(stub.port))!,
      onMessage: vi.fn(),
      signal: controller.signal,
      log: vi.fn(),
      sleep: async (ms) => {
        pauses.push(ms);
        if (pauses.length === 3) controller.abort();
      },
    });
    await stub.close();
    expect(pauses).toEqual([2000, 5000, 10000]);
  });

  it("takes the sender from the account the server reports, and drops a message with no account", async () => {
    const stub = await startIrcStub({ accountTag: true });
    const controller = new AbortController();
    const received: Array<{ senderId: string; sender: string }> = [];
    const guard = setTimeout(() => controller.abort(), 3000);
    const run = runIrcInbound({
      settings: ircSettings(ircEnv(stub.port))!,
      onMessage: (message) => {
        received.push({ senderId: message.senderId, sender: message.sender });
        if (received.length === 2) controller.abort();
      },
      signal: controller.signal,
      log: vi.fn(),
    });
    await waitFor(() => stub.lines.includes("JOIN #omc"));
    stub.push("@account=alice :mallory!m@h PRIVMSG #omc :one");
    stub.push(":alice!a@h PRIVMSG #omc :two");
    stub.push("@account=bob :bob!b@h PRIVMSG #omc :three");
    await run;
    clearTimeout(guard);
    await stub.close();

    expect(stub.lines).toContain("CAP REQ :account-tag");
    expect(received).toEqual([
      { senderId: "alice", sender: "mallory" },
      { senderId: "bob", sender: "bob" },
    ]);
  });

  it("logs one line per nick for a message with no account, and keeps listening", async () => {
    const stub = await startIrcStub({ accountTag: true });
    const controller = new AbortController();
    const received: string[] = [];
    const log = vi.fn();
    const guard = setTimeout(() => controller.abort(), 3000);
    const run = runIrcInbound({
      settings: ircSettings(ircEnv(stub.port))!,
      onMessage: (message) => {
        received.push(message.sender);
        if (message.sender === "alice") controller.abort();
      },
      signal: controller.signal,
      log,
    });
    await waitFor(() => stub.lines.includes("JOIN #omc"));
    stub.push(":carol!c@h PRIVMSG #omc :one");
    stub.push(":carol!c@h PRIVMSG #omc :two");
    stub.push(":dave!d@h PRIVMSG #omc :three");
    stub.push("@account=alice :alice!a@h PRIVMSG #omc :four");
    await run;
    clearTimeout(guard);
    await stub.close();

    expect(received).toEqual(["alice"]);
    const warnings = log.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("dropped a message"));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("carol");
    expect(warnings[1]).toContain("dave");
  });

  it("warns once at start when the server does not confirm account-tag", async () => {
    const stub = await startIrcStub();
    const controller = new AbortController();
    const log = vi.fn();
    const run = runIrcInbound({ settings: ircSettings(ircEnv(stub.port))!, onMessage: vi.fn(), signal: controller.signal, log });
    await waitFor(() => stub.lines.includes("JOIN #omc"));
    controller.abort();
    await run;
    await stub.close();

    const warnings = log.mock.calls.filter(([text]) => String(text).includes("account-tag"));
    expect(warnings).toHaveLength(1);
  });

  it("joins the channel again after a refused join and after a kick", async () => {
    const stub = await startIrcStub({ refuseFirstJoin: true });
    const controller = new AbortController();
    const log = vi.fn();
    const guard = setTimeout(() => controller.abort(), 3000);
    const run = runIrcInbound({
      settings: ircSettings(ircEnv(stub.port))!,
      onMessage: vi.fn(),
      signal: controller.signal,
      log,
      rejoinMs: 20,
    });
    await waitFor(() => stub.lines.filter((line) => line === "JOIN #omc").length === 2);
    stub.push(":op!o@h KICK #omc omc :bye");
    await waitFor(() => stub.lines.filter((line) => line === "JOIN #omc").length === 3);
    controller.abort();
    await run;
    clearTimeout(guard);
    await stub.close();

    expect(log).toHaveBeenCalledWith(expect.stringMatching(/left #omc \(473\)/));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/left #omc \(KICK\)/));
  });

  it("drops a connection that goes silent without closing, and reconnects", async () => {
    const stub = await startIrcStub({ answerPing: false });
    const controller = new AbortController();
    const log = vi.fn();
    const guard = setTimeout(() => controller.abort(), 3000);
    await runIrcInbound({
      settings: ircSettings(ircEnv(stub.port))!,
      onMessage: vi.fn(),
      signal: controller.signal,
      log,
      sleep: async () => controller.abort(),
      idle: { pingMs: 50, deadMs: 50 },
    });
    clearTimeout(guard);
    await stub.close();

    expect(stub.lines).toContain("PING :omc-idle");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/no data from the server/));
  });

  it("reconnects after a failed connection with the first backoff pause", async () => {
    const stub = await startIrcStub();
    const port = stub.port;
    await stub.close();
    const controller = new AbortController();
    const log = vi.fn();
    const sleep = vi.fn(async () => controller.abort());
    await runIrcInbound({
      settings: ircSettings(ircEnv(port))!,
      onMessage: vi.fn(),
      signal: controller.signal,
      log,
      sleep,
    });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^WARN: irc connection failed/));
    expect(sleep).toHaveBeenCalledWith(2000, expect.anything());
  });
});

describe("irc send", () => {
  it("sends a 1000 byte reply as three PRIVMSG lines to the channel, then quits", async () => {
    const stub = await startIrcStub();
    const text = "a".repeat(1000);
    const result = await sendIrc({ ...payload, message: text }, ircEnv(stub.port));
    await stub.close();

    expect(result).toEqual({ platform: "irc", success: true });
    const privmsgs = stub.lines.filter((line) => line.startsWith("PRIVMSG #omc :")).map((line) => line.slice("PRIVMSG #omc :".length));
    expect(privmsgs).toHaveLength(3);
    for (const part of privmsgs) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(IRC_MAX_PRIVMSG_BYTES);
    expect(privmsgs.join("")).toBe(text);
    expect(stub.lines.some((line) => line.startsWith("QUIT"))).toBe(true);
  });

  it("cannot be steered into another IRC command by a newline in the text", async () => {
    const stub = await startIrcStub();
    const result = await sendIrc({ ...payload, message: "first\r\nQUIT :injected" }, ircEnv(stub.port));
    await stub.close();

    expect(result.success).toBe(true);
    expect(stub.lines).toContain("PRIVMSG #omc :first");
    expect(stub.lines).toContain("PRIVMSG #omc :QUIT :injected");
    expect(stub.lines).not.toContain("QUIT :injected");
  });

  it("retries once under another send nick when the first one is taken", async () => {
    const stub = await startIrcStub({ takenNick: "omc-tx" });
    const result = await sendIrc(payload, ircEnv(stub.port));
    await stub.close();

    expect(result).toEqual({ platform: "irc", success: true });
    expect(stub.lines).toContain("NICK omc-tx2");
    expect(stub.lines).toContain("PRIVMSG #omc :hello");
  });

  it("fails at once with the server's code when the channel refuses the join", async () => {
    const stub = await startIrcStub({ refuseJoin: true });
    const result = await sendIrc(payload, ircEnv(stub.port), { timeoutMs: 3000 });
    await stub.close();

    expect(result.success).toBe(false);
    expect(result.error).toContain("473");
    expect(stub.lines.some((line) => line.startsWith("PRIVMSG #omc"))).toBe(false);
  });

  it("never identifies the send nick to NickServ with the main nick's password", async () => {
    const stub = await startIrcStub();
    const result = await sendIrc(payload, ircEnv(stub.port, { OMC_IRC_NICKSERV_PASSWORD: "main-secret" }));
    await stub.close();

    expect(result.success).toBe(true);
    expect(stub.lines.some((line) => line.startsWith("PRIVMSG NickServ"))).toBe(false);
  });

  it("sends at most IRC_MAX_PRIVMSG_LINES lines and marks the cut", async () => {
    const stub = await startIrcStub();
    const result = await sendIrc({ ...payload, message: "x".repeat(450 * 12) }, ircEnv(stub.port), { paceMs: 1 });
    await stub.close();

    const privmsgs = stub.lines.filter((line) => line.startsWith("PRIVMSG #omc :"));
    expect(result.success).toBe(true);
    expect(privmsgs).toHaveLength(IRC_MAX_PRIVMSG_LINES);
    expect(privmsgs[privmsgs.length - 1]).toBe("PRIVMSG #omc :[message truncated]");
  });

  it("fails when the server refuses a line after the join, even though the join went through", async () => {
    const stub = await startIrcStub({ refuseMessages: true });
    const result = await sendIrc(payload, ircEnv(stub.port));
    await stub.close();

    expect(stub.lines).toContain("PRIVMSG #omc :hello");
    expect(result.success).toBe(false);
    expect(result.error).toContain("404");
  });

  it("fails when the server never confirms the lines before the timeout", async () => {
    const stub = await startIrcStub({ answerPing: false });
    const result = await sendIrc(payload, ircEnv(stub.port), { timeoutMs: 500 });
    await stub.close();

    expect(stub.lines).toContain("PRIVMSG #omc :hello");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not confirmed/);
  });

  it("reports a timeout when the channel join is never confirmed", async () => {
    const stub = await startIrcStub({ echoJoin: false });
    const result = await sendIrc(payload, ircEnv(stub.port), { timeoutMs: 200 });
    await stub.close();

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/timed out/);
  });

  it("matches the join echo to the nick the server registered, when it shortens the send nick", async () => {
    const stub = await startIrcStub({ nickLimit: 9 });
    const result = await sendIrc(payload, ircEnv(stub.port, { OMC_IRC_NICK: "omcbotlongnick" }), { timeoutMs: 2000 });
    await stub.close();

    expect(stub.lines).toContain("NICK omcbotlongnick-tx");
    expect(result).toEqual({ platform: "irc", success: true });
  });

  it("fails without settings", async () => {
    const result = await sendIrc(payload, {});
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/OMC_IRC_SERVER/);
  });
});
