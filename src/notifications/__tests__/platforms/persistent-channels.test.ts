import { createServer as createTcpServer, connect as connectTcp, type Server as TcpServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import {
  clickclackInbound,
  runClickClackInbound,
  sendClickClack,
} from "../../platforms/clickclack.js";
import { decodeServerFrame, encodeClientFrame, openWebSocket } from "../../platforms/ws-client.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";
import { runTwitchInbound, sendTwitch, twitchPrivmsg } from "../../platforms/twitch.js";
import { startFakeWsServer, waitFor, type FakeWsServer } from "./ws-fake.js";

const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("websocket client framing", () => {
  it("masks client frames and reads an unmasked server frame", () => {
    const masked = encodeClientFrame(1, Buffer.from("hi"));
    expect(masked[0]).toBe(0x81);
    expect(masked[1] & 0x80).toBe(0x80);
    const decoded = decodeServerFrame(Buffer.from([0x81, 0x02, 0x68, 0x69]));
    expect(decoded).toEqual({ fin: true, opcode: 1, payload: Buffer.from("hi"), consumed: 4 });
  });

  it("waits for the rest of a frame and reads the 16-bit length form", () => {
    const body = Buffer.alloc(200, 0x61);
    const frame = Buffer.concat([Buffer.from([0x81, 126, 0, 200]), body]);
    expect(decodeServerFrame(frame.subarray(0, 100))).toBeNull();
    const complete = decodeServerFrame(frame);
    expect(complete).not.toBeNull();
    expect(complete !== null && complete !== "too-large" ? complete.payload.length : 0).toBe(200);
  });

  it("delivers a server message and sends one masked message back", async () => {
    const server = await startFakeWsServer({ onConnect: (connection) => connection.send('{"hello":true}') });
    servers.push(server);
    const got: string[] = [];
    const client = await openWebSocket({ url: server.url, onMessage: (text) => got.push(text) });
    client.send("ping");
    await waitFor(() => got.length === 1 && server.connections[0].received.length === 1);
    expect(got).toEqual(['{"hello":true}']);
    expect(server.connections[0].received).toEqual(["ping"]);
    client.close();
  });
});

describe("clickclack", () => {
  const event = (id: string, author: string, body: string): string =>
    JSON.stringify({
      type: "message.created",
      payload: { message: { id, body, author_id: author, channel_id: "ch-1", author: { display_name: "Ann" } } },
    });

  it("maps a message event and drops the bot's own messages and other event types", () => {
    expect(clickclackInbound(event("m1", "user-1", " hello "), "bot-1")).toEqual({
      platform: "clickclack",
      chat: "ch-1",
      senderId: "user-1",
      sender: "Ann",
      messageId: "m1",
      text: "hello",
    });
    expect(clickclackInbound(event("m2", "bot-1", "mine"), "bot-1")).toBeNull();
    expect(clickclackInbound(JSON.stringify({ type: "presence.changed", payload: {} }), "bot-1")).toBeNull();
  });

  it("delivers a message from an allowed author over the socket and drops the other author", async () => {
    const server = await startFakeWsServer({
      onConnect: (connection) => {
        connection.send(event("m1", "user-1", "hello"));
        connection.send(event("m2", "user-2", "spam"));
      },
    });
    servers.push(server);
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runClickClackInbound({
      settings: { baseUrl: `http://127.0.0.1:${server.port}`, token: "tok", workspace: "ws-1" },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: (senderId) => senderId === "user-1",
    });
    await waitFor(() => received.length === 1);
    controller.abort();
    await run;
    expect(received.map((message) => message.messageId)).toEqual(["m1"]);
    expect(server.connections[0].headers.authorization).toBe("Bearer tok");
  });

  it("posts a reply to the home channel with the bot token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    const env = { OMC_CLICKCLACK_URL: "https://cc.example/", OMC_CLICKCLACK_TOKEN: "tok", OMC_CLICKCLACK_HOME_CHANNEL: "ch-1" };
    const result = await sendClickClack({ event: "session-stop", sessionId: "s", message: "reply" } as never, env, fakeFetch);
    expect(result).toEqual({ platform: "clickclack", success: true });
    expect(calls[0].url).toBe("https://cc.example/api/channels/ch-1/messages");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ body: "reply", body_format: "markdown" });
  });
});

interface FakeIrc {
  port: number;
  lines: string[];
  close(): Promise<void>;
}

async function startIrc(onLine: (line: string, write: (text: string) => void) => void): Promise<FakeIrc> {
  const lines: string[] = [];
  const sockets = new Set<Socket>();
  const server: TcpServer = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (chunk: Buffer | string) => {
      pending += String(chunk);
      let end = pending.indexOf("\r\n");
      while (end >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        lines.push(line);
        onLine(line, (text) => socket.write(`${text}\r\n`));
        end = pending.indexOf("\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    lines,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

describe("twitch", () => {
  it("reads channel PRIVMSG lines with or without tags and ignores other channels", () => {
    expect(twitchPrivmsg(":ann!ann@ann.tmi.twitch.tv PRIVMSG #chan :hi there", "chan")).toEqual({ nick: "ann", text: "hi there" });
    expect(twitchPrivmsg("@badge-info=;user-id=5 :ann!a@a PRIVMSG #chan :x", "chan")).toEqual({ nick: "ann", text: "x" });
    expect(twitchPrivmsg(":ann!a@a PRIVMSG #other :x", "chan")).toBeNull();
    expect(twitchPrivmsg("PING :tmi.twitch.tv", "chan")).toBeNull();
  });

  it("logs in, joins, answers PING and delivers a message from an allowed login only", async () => {
    const irc = await startIrc((line, write) => {
      if (line.startsWith("JOIN")) {
        write(":user1!user1@user1.tmi.twitch.tv PRIVMSG #chan :hello there");
        write(":spam!s@s.tmi.twitch.tv PRIVMSG #chan :buy now");
        write("PING :tmi.twitch.tv");
      }
    });
    servers.push(irc);
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runTwitchInbound({
      settings: { token: "tok", nick: "omcbot", channel: "chan", host: "127.0.0.1", port: irc.port },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: (login) => login === "user1",
      connect: (host, port) => connectTcp({ host, port }),
    });
    await waitFor(() => received.length === 1 && irc.lines.includes("PONG :tmi.twitch.tv"));
    controller.abort();
    await run;
    expect(irc.lines).toEqual(expect.arrayContaining(["PASS oauth:tok", "NICK omcbot", "CAP REQ :twitch.tv/tags", "JOIN #chan"]));
    expect(received).toEqual([expect.objectContaining({ platform: "twitch", senderId: "user1", text: "hello there" })]);
  });

  it("sends one PRIVMSG per part on a short session and quits", async () => {
    // Twitch echoes the JOIN; the send waits for it before any PRIVMSG.
    const irc = await startIrc((line, write) => {
      if (line.startsWith("JOIN ")) write(":omcbot!omcbot@omcbot.tmi.twitch.tv JOIN #chan");
    });
    servers.push(irc);
    const env = {
      OMC_TWITCH_TOKEN: "oauth:tok",
      OMC_TWITCH_NICK: "omcbot",
      OMC_TWITCH_CHANNEL: "#chan",
      OMC_TWITCH_HOST: "127.0.0.1",
      OMC_TWITCH_PORT: String(irc.port),
    };
    const result = await sendTwitch(
      { event: "session-stop", sessionId: "s", message: "hi" } as never,
      env,
      (host, port) => connectTcp({ host, port }),
    );
    expect(result).toEqual({ platform: "twitch", success: true });
    await waitFor(() => irc.lines.includes("QUIT"));
    expect(irc.lines).toEqual(expect.arrayContaining(["PASS oauth:tok", "JOIN #chan", "PRIVMSG #chan :hi"]));
  });
});

describe("registration of the persistent-connection platforms", () => {
  it("registers each adapter behind its own switch", () => {
    for (const id of ["clickclack", "twitch", "nostr", "qqbot"]) {
      expect(platformAdapter(id)?.id).toBe(id);
    }
    expect(isAdapterActivated("clickclack", { OMC_CLICKCLACK: "1" })).toBe(true);
    expect(isAdapterActivated("qqbot", { OMC_QQBOT: "1" })).toBe(true);
    expect(isAdapterActivated("twitch", {})).toBe(false);
  });
});
