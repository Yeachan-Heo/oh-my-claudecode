/**
 * Twitch chat adapter. The chat is IRC over TLS (irc.chat.twitch.tv:6697 by default): the connection logs in with the
 * OAuth token, requests tags, joins the channel and reads PRIVMSG lines. Settings: OMC_TWITCH_TOKEN (the OAuth token,
 * with or without the oauth: prefix), OMC_TWITCH_NICK (the bot login), OMC_TWITCH_CHANNEL (channel name, with or
 * without #), OMC_TWITCH_HOST, OMC_TWITCH_PORT. The sender id is the lower-case login.
 */

import { connect as connectTls, TLSSocket } from "node:tls";
import type { Socket } from "node:net";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { IRC_MAX_PRIVMSG_BYTES, IRC_MAX_PRIVMSG_LINES, splitForIrc, type IrcIdleTimings } from "./irc.js";

const DEFAULT_HOST = "irc.chat.twitch.tv";
const DEFAULT_PORT = 6697;
const RETRY_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Silence on a chat connection before the client asks the server with its own PING, and the further silence that drops it. */
const TWITCH_IDLE_TIMINGS: IrcIdleTimings = { pingMs: 120_000, deadMs: 30_000 };
const TWITCH_IDLE_PING_TOKEN = "omc-idle";
/** NOTICE texts with which Twitch refuses the OAuth token. A retry cannot succeed, so the listener stops. */
const TWITCH_AUTH_NOTICES = new Set(["Login authentication failed", "Improperly formatted auth"]);

export interface TwitchSettings {
  token?: string;
  nick?: string;
  channel?: string;
  host: string;
  port: number;
}

export function twitchSettings(env: NodeJS.ProcessEnv = process.env): TwitchSettings {
  const port = env.OMC_TWITCH_PORT?.trim();
  const channel = env.OMC_TWITCH_CHANNEL?.trim().replace(/^#/, "").toLowerCase();
  return {
    token: env.OMC_TWITCH_TOKEN?.trim().replace(/^oauth:/i, "") || undefined,
    nick: env.OMC_TWITCH_NICK?.trim().toLowerCase() || undefined,
    channel: channel || undefined,
    host: env.OMC_TWITCH_HOST?.trim() || DEFAULT_HOST,
    port: port ? Number(port) : DEFAULT_PORT,
  };
}

/** The sender and text of one channel PRIVMSG, or null for any other line. Tags are skipped. */
export function twitchPrivmsg(line: string, channel: string): { nick: string; text: string } | null {
  const match = /^(?:@\S+\s+)?:([^!\s]+)!\S+\s+PRIVMSG\s+#(\S+)\s+:(.*)$/.exec(line);
  if (!match || match[2].toLowerCase() !== channel) return null;
  return { nick: match[1].toLowerCase(), text: match[3].trim() };
}

export type TwitchConnect = (host: string, port: number) => Socket;

function defaultConnect(host: string, port: number): Socket {
  return connectTls({ host, port, servername: host });
}

/** Logs in and joins the channel on a new connection; `onLine` gets every line from the server. */
function openSession(settings: TwitchSettings, connect: TwitchConnect, onLine: (line: string) => void): {
  socket: Socket;
  write: (line: string) => void;
} {
  const socket = connect(settings.host, settings.port);
  const write = (line: string): void => {
    if (!socket.destroyed) socket.write(`${line}\r\n`);
  };
  const ready = (): void => {
    write(`PASS oauth:${settings.token}`);
    write(`NICK ${settings.nick}`);
    write("CAP REQ :twitch.tv/tags");
    write(`JOIN #${settings.channel}`);
  };
  if (socket instanceof TLSSocket) socket.once("secureConnect", ready);
  else socket.once("connect", ready);
  let pending = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: Buffer | string) => {
    pending += String(chunk);
    let end = pending.indexOf("\r\n");
    while (end >= 0) {
      onLine(pending.slice(0, end));
      pending = pending.slice(end + 2);
      end = pending.indexOf("\r\n");
    }
  });
  return { socket, write };
}

export interface TwitchInboundOptions {
  settings: TwitchSettings & { token: string; nick: string; channel: string };
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  connect?: TwitchConnect;
  idle?: IrcIdleTimings;
}

/** The reason Twitch gives for refusing the OAuth token, or undefined for any other line. */
function twitchAuthRefusal(line: string): string | undefined {
  const text = /^(?:@\S+\s+)?:\S+\s+NOTICE\s+\S+\s+:(.*)$/.exec(line)?.[1].trim();
  return text !== undefined && TWITCH_AUTH_NOTICES.has(text) ? text : undefined;
}

/**
 * Keeps one chat session open until the signal aborts; a closed session is opened again after RETRY_MS. A silent session is
 * probed with PING and dropped; a refused login stops the listener.
 */
export async function runTwitchInbound(options: TwitchInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed } = options;
  const connect = options.connect ?? defaultConnect;
  const idle = options.idle ?? TWITCH_IDLE_TIMINGS;
  let rejected = false;
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let pingSent = false;
      // Silence on an open socket raises no event: this timer is the only sign of a connection that died quietly (laptop
      // asleep, network changed). After pingMs without data the client asks the server; deadMs more without data drops it.
      const armIdle = (ms: number): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(onIdle, ms);
      };
      const onIdle = (): void => {
        if (!pingSent) {
          pingSent = true;
          session.write(`PING :${TWITCH_IDLE_PING_TOKEN}`);
          armIdle(idle.deadMs);
          return;
        }
        log("WARN: Twitch connection went silent; reconnecting");
        session.socket.destroy();
      };
      const session = openSession(settings, connect, (line) => {
        pingSent = false;
        armIdle(idle.pingMs);
        if (line.startsWith("PING")) {
          session.write(`PONG${line.slice(4)}`);
          return;
        }
        const refusal = twitchAuthRefusal(line);
        if (refusal !== undefined) {
          rejected = true;
          log(`ERROR: Twitch refused the login (${refusal}); the listener stopped. Check OMC_TWITCH_TOKEN.`);
          session.socket.destroy();
          return;
        }
        const privmsg = twitchPrivmsg(line, settings.channel);
        if (!privmsg || privmsg.nick === settings.nick || privmsg.text === "") return;
        if (!senderAllowed(privmsg.nick)) return;
        const message: InboundMessage = {
          platform: "twitch",
          chat: settings.channel,
          senderId: privmsg.nick,
          sender: privmsg.nick,
          messageId: `${privmsg.nick}:${Date.now()}:${privmsg.text.length}`,
          text: privmsg.text,
        };
        void onMessage(message);
      });
      armIdle(idle.pingMs);
      session.socket.on("error", (error) => log(`WARN: Twitch connection failed: ${String(error)}`));
      const destroy = (): void => { session.socket.destroy(); };
      session.socket.on("close", () => {
        clearTimeout(idleTimer);
        signal.removeEventListener("abort", destroy);
        resolve();
      });
      signal.addEventListener("abort", destroy, { once: true });
    });
    if (rejected || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, RETRY_MS);
      signal.addEventListener("abort", wake, { once: true });
    });
  }
}

/** True for the server's echo of our own JOIN to the channel. Sending before it can lose the message. */
function isOwnJoin(line: string, nick: string, channel: string): boolean {
  return line.startsWith(`:${nick}!`) && line.endsWith(` JOIN #${channel}`);
}

/**
 * The PRIVMSG texts of a notification. Only when the text has more parts than IRC_MAX_PRIVMSG_LINES are consecutive parts
 * joined while they fit one line; a text that still does not fit ends in the marker line, as the IRC adapter does.
 */
function twitchLines(text: string): string[] {
  const parts = splitForIrc(text);
  if (parts.length <= IRC_MAX_PRIVMSG_LINES) return parts;
  const lines: string[] = [];
  for (const part of parts) {
    const last = lines.length - 1;
    if (last >= 0 && Buffer.byteLength(`${lines[last]} ${part}`) <= IRC_MAX_PRIVMSG_BYTES) lines[last] += ` ${part}`;
    else lines.push(part);
  }
  return lines.length > IRC_MAX_PRIVMSG_LINES ? [...lines.slice(0, IRC_MAX_PRIVMSG_LINES - 1), "[message truncated]"] : lines;
}

/**
 * Sends the notification to the channel on a short session: login, join, wait for the JOIN echo, one PRIVMSG per line of
 * twitchLines, then QUIT. The session is bounded by REQUEST_TIMEOUT_MS.
 */
export function sendTwitch(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  connect: TwitchConnect = defaultConnect,
): Promise<NotificationResult> {
  const settings = twitchSettings(env);
  if (!settings.token || !settings.nick || !settings.channel) {
    return Promise.resolve({
      platform: "twitch",
      success: false,
      error: "OMC_TWITCH_TOKEN, OMC_TWITCH_NICK and OMC_TWITCH_CHANNEL must be set",
    });
  }
  const nick: string = settings.nick;
  const channel: string = settings.channel;
  return new Promise<NotificationResult>((resolve) => {
    let finished = false;
    let sent = false;
    const session = openSession(settings, connect, (line) => {
      if (line.startsWith("PING")) {
        session.write(`PONG${line.slice(4)}`);
        return;
      }
      if (isOwnJoin(line, nick, channel)) sendParts();
    });
    const finish = (result: NotificationResult): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (result.success) session.socket.end();
      else session.socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ platform: "twitch", success: false, error: "Twitch send timed out" }),
      REQUEST_TIMEOUT_MS,
    );
    const sendParts = (): void => {
      if (sent) return;
      sent = true;
      for (const part of twitchLines(payload.message)) session.write(`PRIVMSG #${channel} :${part}`);
      session.write("QUIT");
      finish({ platform: "twitch", success: true });
    };
    session.socket.on("error", (error) => finish({ platform: "twitch", success: false, error: `Twitch send failed: ${String(error)}` }));
    session.socket.on("close", () => finish({ platform: "twitch", success: false, error: "Twitch connection closed before the send" }));
  });
}

export const twitchAdapter: PlatformAdapter = {
  id: "twitch",
  // The notification goes to the public chat that every viewer reads: a pairing code there would be shown to all of them.
  allowsPairing: false,
  send: (payload) => sendTwitch(payload),
  async startInbound(onMessage, signal, log) {
    const settings = twitchSettings();
    if (!settings.token || !settings.nick || !settings.channel) {
      log("ERROR: Twitch listener not started: OMC_TWITCH_TOKEN, OMC_TWITCH_NICK and OMC_TWITCH_CHANNEL are required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await runTwitchInbound({
      settings: { ...settings, token: settings.token, nick: settings.nick, channel: settings.channel },
      onMessage,
      signal,
      log,
      senderAllowed: (senderId) => senderAllowed("twitch", senderId),
    });
  },
};
