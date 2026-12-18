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
import { splitForIrc } from "./irc.js";

const DEFAULT_HOST = "irc.chat.twitch.tv";
const DEFAULT_PORT = 6697;
const RETRY_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;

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
}

/** Keeps one chat session open until the signal aborts; a closed session is opened again after RETRY_MS. */
export async function runTwitchInbound(options: TwitchInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed } = options;
  const connect = options.connect ?? defaultConnect;
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const session = openSession(settings, connect, (line) => {
        if (line.startsWith("PING")) {
          session.write(`PONG${line.slice(4)}`);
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
      session.socket.on("error", (error) => log(`WARN: Twitch connection failed: ${String(error)}`));
      session.socket.on("close", () => resolve());
      signal.addEventListener("abort", () => session.socket.destroy(), { once: true });
    });
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, RETRY_MS);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}

/** True for the server's echo of our own JOIN to the channel. Sending before it can lose the message. */
function isOwnJoin(line: string, nick: string, channel: string): boolean {
  return line.startsWith(`:${nick}!`) && line.endsWith(` JOIN #${channel}`);
}

/**
 * Sends the notification to the channel on a short session: login, join, wait for the JOIN echo, one PRIVMSG per part,
 * then QUIT. The session is bounded by REQUEST_TIMEOUT_MS.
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
    let session: ReturnType<typeof openSession> | undefined;
    const finish = (result: NotificationResult): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (result.success) session?.socket.end();
      else session?.socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ platform: "twitch", success: false, error: "Twitch send timed out" }),
      REQUEST_TIMEOUT_MS,
    );
    const sendParts = (): void => {
      if (sent || !session) return;
      sent = true;
      for (const part of splitForIrc(payload.message)) session.write(`PRIVMSG #${channel} :${part}`);
      session.write("QUIT");
      finish({ platform: "twitch", success: true });
    };
    session = openSession(settings, connect, (line) => {
      if (line.startsWith("PING")) {
        session?.write(`PONG${line.slice(4)}`);
        return;
      }
      if (isOwnJoin(line, nick, channel)) sendParts();
    });
    session.socket.on("error", (error) => finish({ platform: "twitch", success: false, error: `Twitch send failed: ${String(error)}` }));
    session.socket.on("close", () => finish({ platform: "twitch", success: false, error: "Twitch connection closed before the send" }));
  });
}

export const twitchAdapter: PlatformAdapter = {
  id: "twitch",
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
