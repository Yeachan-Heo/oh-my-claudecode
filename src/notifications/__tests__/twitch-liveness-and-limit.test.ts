import { connect as connectTcp, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { NotificationPayload } from "../types.js";
import { runTwitchInbound, sendTwitch, type TwitchConnect } from "../platforms/twitch.js";
import { waitFor } from "./platforms/ws-fake.js";

interface FakeTwitch {
  port: number;
  /** Every line the client sent, in order. */
  lines: string[];
  /** Accepted connections. */
  connections: number;
  /** Connections the client has closed. */
  closed: number;
  close(): Promise<void>;
}

const fakes: FakeTwitch[] = [];

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

/** A fake Twitch chat server. `onLine` gets each client line and a write function for lines back to the client. */
async function startTwitch(onLine: (line: string, write: (text: string) => void) => void = () => undefined): Promise<FakeTwitch> {
  const fake: FakeTwitch = { port: 0, lines: [], connections: 0, closed: 0, close: () => Promise.resolve() };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    fake.connections += 1;
    sockets.add(socket);
    socket.on("close", () => {
      fake.closed += 1;
      sockets.delete(socket);
    });
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (chunk: Buffer | string) => {
      pending += String(chunk);
      let end = pending.indexOf("\r\n");
      while (end >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        fake.lines.push(line);
        onLine(line, (text) => socket.write(`${text}\r\n`));
        end = pending.indexOf("\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  fake.port = (server.address() as AddressInfo).port;
  fake.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  fakes.push(fake);
  return fake;
}

const connectTo: TwitchConnect = (host, port) => connectTcp({ host, port });

/** Twitch echoes our own JOIN; the send waits for it before it posts. */
function echoJoin(line: string, write: (text: string) => void): void {
  if (line.startsWith("JOIN ")) write(":omcbot!omcbot@omcbot.tmi.twitch.tv JOIN #chan");
}

function sendEnv(port: number): NodeJS.ProcessEnv {
  return {
    OMC_TWITCH_TOKEN: "oauth:tok",
    OMC_TWITCH_NICK: "omcbot",
    OMC_TWITCH_CHANNEL: "#chan",
    OMC_TWITCH_HOST: "127.0.0.1",
    OMC_TWITCH_PORT: String(port),
  };
}

function notification(message: string): NotificationPayload {
  return { event: "session-stop", sessionId: "s", message } as never;
}

describe("twitch send line limit", () => {
  it("caps a long notification at the IRC line limit and ends it with the truncation marker", async () => {
    const twitch = await startTwitch(echoJoin);
    // 30 parts of 400 bytes: no two share a line, so each part would be its own PRIVMSG without the cap.
    const message = Array.from({ length: 30 }, (_, index) => `${String(index).padStart(2, "0")}${"x".repeat(398)}`).join("\n");
    const result = await sendTwitch(notification(message), sendEnv(twitch.port), connectTo);
    expect(result).toEqual({ platform: "twitch", success: true });
    await waitFor(() => twitch.lines.includes("QUIT"));
    const privmsgs = twitch.lines.filter((line) => line.startsWith("PRIVMSG "));
    expect(privmsgs).toHaveLength(8);
    expect(privmsgs[0]).toBe(`PRIVMSG #chan :00${"x".repeat(398)}`);
    expect(privmsgs[7]).toBe("PRIVMSG #chan :[message truncated]");
  });

  it("joins short parts into shared lines before it truncates", async () => {
    const twitch = await startTwitch(echoJoin);
    const parts = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    const result = await sendTwitch(notification(parts.join("\n")), sendEnv(twitch.port), connectTo);
    expect(result).toEqual({ platform: "twitch", success: true });
    await waitFor(() => twitch.lines.includes("QUIT"));
    expect(twitch.lines.filter((line) => line.startsWith("PRIVMSG "))).toEqual([`PRIVMSG #chan :${parts.join(" ")}`]);
  });
});

describe("twitch inbound liveness", () => {
  it("probes a silent connection with its own PING and then drops it", async () => {
    // The server never answers, so the client must send PING and then close the socket.
    const twitch = await startTwitch();
    const controller = new AbortController();
    const run = runTwitchInbound({
      settings: { token: "tok", nick: "omcbot", channel: "chan", host: "127.0.0.1", port: twitch.port },
      onMessage: () => undefined,
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: () => true,
      connect: connectTo,
      idle: { pingMs: 40, deadMs: 40 },
    });
    await waitFor(() => twitch.lines.includes("PING :omc-idle"));
    await waitFor(() => twitch.closed === 1);
    controller.abort();
    await run;
  });

  it("keeps a connection that answers the PING", async () => {
    const twitch = await startTwitch((line, write) => {
      if (line === "PING :omc-idle") write(":tmi.twitch.tv PONG tmi.twitch.tv :omc-idle");
    });
    const controller = new AbortController();
    const run = runTwitchInbound({
      settings: { token: "tok", nick: "omcbot", channel: "chan", host: "127.0.0.1", port: twitch.port },
      onMessage: () => undefined,
      signal: controller.signal,
      log: () => undefined,
      senderAllowed: () => true,
      connect: connectTo,
      idle: { pingMs: 40, deadMs: 200 },
    });
    await waitFor(() => twitch.lines.filter((line) => line === "PING :omc-idle").length >= 3);
    expect(twitch.closed).toBe(0);
    controller.abort();
    await run;
  });
});

describe("twitch login refusal", () => {
  it.each(["Login authentication failed", "Improperly formatted auth"])(
    "logs a refused login (%s) and stops instead of reconnecting",
    async (notice) => {
      const twitch = await startTwitch((line, write) => {
        if (line.startsWith("PASS ")) write(`:tmi.twitch.tv NOTICE * :${notice}`);
      });
      const logs: string[] = [];
      let finished = false;
      const run = runTwitchInbound({
        settings: { token: "secret-token", nick: "omcbot", channel: "chan", host: "127.0.0.1", port: twitch.port },
        onMessage: () => undefined,
        signal: new AbortController().signal,
        log: (message) => logs.push(message),
        senderAllowed: () => true,
        connect: connectTo,
      }).then(() => {
        finished = true;
      });
      await waitFor(() => finished);
      await run;
      expect(twitch.connections).toBe(1);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(new RegExp(`^ERROR: Twitch refused the login \\(${notice}\\)`));
      expect(logs[0]).not.toContain("secret-token");
    },
  );
});
