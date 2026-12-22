/**
 * IRC adapter: posts notifications to a channel and reads the messages posted in it. Protocol behaviour (PASS, NICK,
 * USER, JOIN after 001, PONG, NickServ IDENTIFY, PRIVMSG lines of at most 450 bytes) follows the IRC page of
 * hermes-agent (MIT): apps/docs/content/en/user-guide/messaging/irc.md.
 * Settings come from the environment: OMC_IRC_SERVER, OMC_IRC_CHANNEL (comma-separated), OMC_IRC_NICK, OMC_IRC_PORT,
 * OMC_IRC_TLS=0 for plain text (TLS is the default), OMC_IRC_SERVER_PASSWORD, OMC_IRC_NICKSERV_PASSWORD.
 * The senders are the names in OMC_IRC_ALLOWED_USERS, checked by the listener; names compare without case. When the
 * server confirms the account-tag capability, a sender is the NickServ account it reports, and a message without one is
 * dropped. Without that capability a sender is its nick, which is not proof of identity: anyone can take a nick the owner
 * is not using, so the listener logs a warning at start. NickServ enforcement must be on for every account in
 * OMC_IRC_ALLOWED_USERS. IRC has no message ids and never redelivers a line, so every
 * received line gets its own message id. A send connects as the nick plus a suffix, so it does not clash with the inbound
 * connection that holds the plain nick.
 */

import { randomUUID } from "node:crypto";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

/** Text bytes in one PRIVMSG line; the rest of the 512 byte IRC line is protocol overhead. */
export const IRC_MAX_PRIVMSG_BYTES = 450;
/** A send posts at most this many lines; a longer text ends in a marker line, so the server's flood limit cannot cut it silently. */
export const IRC_MAX_PRIVMSG_LINES = 8;
const TLS_PORT = 6697;
const PLAIN_PORT = 6667;
const SEND_TIMEOUT_MS = 10_000;
/** Reconnect pauses after a failed connection, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
/** Appended to the nick of a send connection; the inbound connection holds the plain nick. */
const SEND_NICK_SUFFIX = "-tx";
/** A connection that stayed up this long was healthy: when it ends, the reconnect pauses start again. */
const HEALTHY_SESSION_MS = 60_000;
/** Silence on a connection before the client asks the server with its own PING, and the further silence that drops it. */
export interface IrcIdleTimings {
  pingMs: number;
  deadMs: number;
}
const IDLE_TIMINGS: IrcIdleTimings = { pingMs: 120_000, deadMs: 30_000 };
const IDLE_PING_TOKEN = "omc-idle";
/** Pause before a channel that refused the join, or kicked the listener, is joined again. */
const REJOIN_DELAY_MS = 30_000;
/** The first PRIVMSG lines of a send go out at once; the rest are paced, so the server's flood control does not cut them. */
const PRIVMSG_BURST = 4;
const PRIVMSG_PACE_MS = 1000;
/** Sent with a PING after the lines; the server's PONG with this token means it took them all. */
const SEND_CONFIRM_TOKEN = "omc-sent";
/** Replies that refuse a PRIVMSG to the channel; the channel is the second parameter. */
const SEND_REFUSED_CODES = new Set(["403", "404", "405", "477"]);
const JOIN_REFUSED_CODES = new Set(["471", "473", "474", "475", "476", "477"]);
const ACCOUNT_TAG_CAP = "account-tag";
const SETTINGS_ERROR =
  "OMC_IRC_SERVER, OMC_IRC_CHANNEL and OMC_IRC_NICK must be set; OMC_IRC_PORT must be a port number from 1 to 65535";

export interface IrcSettings {
  server: string;
  port: number;
  tls: boolean;
  nick: string;
  channels: string[];
  serverPassword?: string;
  nickservPassword?: string;
}

export function ircSettings(env: NodeJS.ProcessEnv = process.env): IrcSettings | null {
  const server = env.OMC_IRC_SERVER?.trim();
  const nick = env.OMC_IRC_NICK?.trim();
  const channels = (env.OMC_IRC_CHANNEL ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (!server || !nick || channels.length === 0) return null;
  const tls = env.OMC_IRC_TLS !== "0";
  const portText = env.OMC_IRC_PORT?.trim();
  const port = portText ? Number(portText) : tls ? TLS_PORT : PLAIN_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    server,
    port,
    tls,
    nick,
    channels,
    serverPassword: env.OMC_IRC_SERVER_PASSWORD || undefined,
    nickservPassword: env.OMC_IRC_NICKSERV_PASSWORD || undefined,
  };
}

/** Split text into PRIVMSG payloads: one per line, each at most IRC_MAX_PRIVMSG_BYTES bytes, never inside a character. */
export function splitForIrc(text: string): string[] {
  const parts: string[] = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    let current = "";
    let bytes = 0;
    for (const character of line.replace(/\0/g, "")) {
      const size = Buffer.byteLength(character);
      if (bytes + size > IRC_MAX_PRIVMSG_BYTES) {
        parts.push(current);
        current = "";
        bytes = 0;
      }
      current += character;
      bytes += size;
    }
    if (current !== "") parts.push(current);
  }
  return parts;
}

export interface IrcMessage {
  prefix?: string;
  command: string;
  params: string[];
  /** IRCv3 message tags, present only on a line that carries them. */
  tags?: Map<string, string>;
}

/** IRCv3 message tags ("a=1;b"); a tag without a value maps to "". Values are kept as sent: account names need no escapes. */
function parseTags(text: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const item of text.split(";")) {
    if (item === "") continue;
    const eq = item.indexOf("=");
    tags.set(eq < 0 ? item : item.slice(0, eq), eq < 0 ? "" : item.slice(eq + 1));
  }
  return tags;
}

/** Parse one IRC line (without CRLF): optional ":prefix", the command, and the parameters; a trailing ":x" is one parameter. */
export function parseIrcLine(line: string): IrcMessage | null {
  let rest = line;
  let tags: Map<string, string> | undefined;
  if (rest.startsWith("@")) {
    const space = rest.indexOf(" ");
    if (space < 0) return null;
    tags = parseTags(rest.slice(1, space));
    rest = rest.slice(space + 1).replace(/^ +/, "");
  }
  let prefix: string | undefined;
  if (rest.startsWith(":")) {
    const space = rest.indexOf(" ");
    if (space < 0) return null;
    prefix = rest.slice(1, space);
    rest = rest.slice(space + 1).replace(/^ +/, "");
  }
  const trailingAt = rest.indexOf(" :");
  const head = trailingAt >= 0 ? rest.slice(0, trailingAt) : rest;
  const words = head.split(" ").filter((word) => word !== "");
  const command = words.shift();
  if (command === undefined) return null;
  const params = trailingAt >= 0 ? [...words, rest.slice(trailingAt + 2)] : words;
  return { prefix, command: command.toUpperCase(), params, tags };
}

/** The nick of a user prefix ("nick!user@host"); undefined for a server prefix. */
function nickOf(prefix: string | undefined): string | undefined {
  if (prefix === undefined || !prefix.includes("!")) return undefined;
  return prefix.slice(0, prefix.indexOf("!"));
}

function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && a.toLowerCase() === b.toLowerCase();
}

/** The nick a send connects with; attempt 1 is the retry after the first send nick was taken. */
function sendNick(nick: string, attempt = 0): string {
  return `${nick}${SEND_NICK_SUFFIX}${attempt > 0 ? String(attempt + 1) : ""}`;
}

/** True for the send nick of this OMC nick, with or without a retry number. */
function isOwnSendNick(name: string, nick: string): boolean {
  return new RegExp(`^${nick.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${SEND_NICK_SUFFIX}\\d*$`, "i").test(name);
}

interface IrcSession {
  /** The nick the server registered this connection under; it can be shorter than the nick asked for. */
  nick: string;
  /** True once the server confirmed account-tag: each message then carries its sender's account. */
  accountTags: boolean;
  /** Write one line; CRLF is added. */
  write(line: string): void;
  /** Send QUIT and close once the line is flushed. */
  quit(reason: string): void;
}

function openSocket(settings: IrcSettings): Socket {
  return settings.tls
    ? connectTls({ host: settings.server, port: settings.port, servername: settings.server })
    : connectTcp({ host: settings.server, port: settings.port });
}

/**
 * One IRC connection as `nick`: registers, identifies to NickServ, joins the channels, answers PING, and passes every
 * other line to onLine. Resolves when the socket closes; rejects on a socket error or a rejected nick; closes at once
 * when the signal aborts.
 */
function runIrcSession(
  settings: IrcSettings,
  nick: string,
  onLine: (message: IrcMessage, session: IrcSession) => void,
  signal: AbortSignal,
  idle: IrcIdleTimings,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = openSocket(settings);
    let buffered = "";
    let settled = false;
    let pingSent = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const write = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    const session: IrcSession = {
      nick,
      accountTags: false,
      write,
      quit: (reason) => socket.end(`QUIT :${reason}\r\n`),
    };
    const onAbort = () => socket.destroy();
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    if (signal.aborted) socket.destroy();
    else signal.addEventListener("abort", onAbort, { once: true });

    // Silence on an open socket raises no event: a peer that vanished (laptop asleep, network changed) is seen only by
    // this timer. After pingMs without data the client asks the server; deadMs more without data drops the connection.
    const onIdle = () => {
      if (!pingSent) {
        pingSent = true;
        write(`PING :${IDLE_PING_TOKEN}`);
        armIdle(idle.deadMs);
        return;
      }
      finish(new Error("no data from the server"));
      socket.destroy();
    };
    const armIdle = (ms: number) => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdle, ms);
    };
    armIdle(idle.pingMs);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      if (settings.serverPassword) write(`PASS ${settings.serverPassword}`);
      write(`CAP REQ :${ACCOUNT_TAG_CAP}`);
      write(`NICK ${nick}`);
      write(`USER ${nick} 0 * :${nick}`);
      write("CAP END");
    });
    socket.on("data", (chunk: string) => {
      pingSent = false;
      armIdle(idle.pingMs);
      buffered += chunk;
      let end = buffered.indexOf("\n");
      while (end >= 0) {
        const line = buffered.slice(0, end).replace(/\r$/, "");
        buffered = buffered.slice(end + 1);
        end = buffered.indexOf("\n");
        const message = parseIrcLine(line);
        if (message === null) continue;
        if (message.command === "PING") {
          write(`PONG :${message.params[0] ?? ""}`);
        } else if (message.command === "001") {
          session.nick = message.params[0] ?? nick;
          if (settings.nickservPassword) write(`PRIVMSG NickServ :IDENTIFY ${settings.nickservPassword}`);
          for (const channel of settings.channels) write(`JOIN ${channel}`);
          onLine(message, session);
        } else if (message.command === "CAP") {
          // CAP <nick> ACK|NAK :<capabilities>; the answer to our REQ arrives before the server registers the connection.
          if (message.params[1] === "ACK" && (message.params[2] ?? "").split(" ").includes(ACCOUNT_TAG_CAP)) {
            session.accountTags = true;
          }
        } else if (message.command === "432" || message.command === "433") {
          finish(new Error(`IRC rejected the nick ${nick} (${message.command})`));
          socket.destroy();
          return;
        } else {
          onLine(message, session);
        }
      }
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () => finish());
  });
}

/** Resolve after ms, or at once when the signal aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export interface IrcInboundOptions {
  settings: IrcSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  /** Waits between reconnects; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Silence limits of the connection; injected by tests. */
  idle?: IrcIdleTimings;
  /** Pause before joining again after a refused join or a kick; injected by tests. */
  rejoinMs?: number;
}

/** A PRIVMSG to a configured channel from another nick becomes an inbound message; anything else is ignored. */
function inboundMessage(
  settings: IrcSettings,
  message: IrcMessage,
  accountTags: boolean,
  unidentified: (nick: string) => void,
): InboundMessage | null {
  if (message.command !== "PRIVMSG") return null;
  const sender = nickOf(message.prefix);
  const target = message.params[0];
  const text = message.params[1];
  if (sender === undefined || target === undefined || text === undefined) return null;
  if (text.startsWith("\u0001")) return null; // CTCP
  if (sameName(sender, settings.nick) || isOwnSendNick(sender, settings.nick)) return null;
  const chat = settings.channels.find((channel) => sameName(target, channel));
  if (chat === undefined) return null;
  let senderId = sender;
  if (accountTags) {
    // The server names the account only for a logged in sender; a message without one is not identified.
    const account = message.tags?.get("account");
    if (account === undefined) {
      unidentified(sender);
      return null;
    }
    senderId = account;
  }
  return { platform: "irc", chat, senderId, sender, messageId: randomUUID(), text };
}

/** The configured channel a server line says the listener has left: a refused join, or a KICK of our own nick. */
function lostChannel(settings: IrcSettings, message: IrcMessage, nick: string): { channel: string; reason: string } | null {
  if (JOIN_REFUSED_CODES.has(message.command)) {
    const channel = settings.channels.find((item) => sameName(message.params[1], item));
    return channel === undefined ? null : { channel, reason: message.command };
  }
  if (message.command === "KICK" && sameName(message.params[1], nick)) {
    const channel = settings.channels.find((item) => sameName(message.params[0], item));
    return channel === undefined ? null : { channel, reason: "KICK" };
  }
  return null;
}

/** Run the listener until the signal aborts. A connection that ends on its own is reopened after the first pause. */
export async function runIrcInbound(options: IrcInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log } = options;
  const sleep = options.sleep ?? delay;
  const idle = options.idle ?? IDLE_TIMINGS;
  const rejoinMs = options.rejoinMs ?? REJOIN_DELAY_MS;
  let failures = 0;
  let warnedNoAccountTag = false;
  const warnedNicks = new Set<string>();
  while (!signal.aborted) {
    const started = Date.now();
    try {
      await runIrcSession(
        settings,
        settings.nick,
        (message, session) => {
          if (message.command === "001" && !session.accountTags && !warnedNoAccountTag) {
            warnedNoAccountTag = true;
            log("WARN: irc server did not confirm account-tag; senders are matched by nick, and anyone can take a nick");
          }
          const lost = lostChannel(settings, message, session.nick);
          if (lost) {
            log(`WARN: irc left ${lost.channel} (${lost.reason}); joining again in ${rejoinMs / 1000} s`);
            // A write after the connection closed does nothing, so a timer left behind is harmless.
            setTimeout(() => session.write(`JOIN ${lost.channel}`), rejoinMs).unref();
          }
          const inbound = inboundMessage(settings, message, session.accountTags, (nick) => {
            if (warnedNicks.has(nick)) return;
            warnedNicks.add(nick);
            log(`WARN: irc dropped a message from ${nick}: the server reported no account for the sender`);
          });
          if (inbound) onMessage(inbound);
        },
        signal,
        idle,
      );
      if (signal.aborted) return;
      log("WARN: irc connection closed by the server; reconnecting");
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: irc connection failed: ${String(error)}`);
    }
    // A quick close or failure keeps the growing pauses, so a server that drops every connection is not hammered.
    if (Date.now() - started >= HEALTHY_SESSION_MS) failures = 0;
    await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
  }
}

/** Writes the PRIVMSG lines of a send: a short burst, then one line per pace, then the PING that confirms them. */
function postLines(session: IrcSession, channel: string, lines: string[], paceMs: number): () => void {
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const writeNext = (): void => {
    timer = undefined;
    if (next < lines.length) session.write(`PRIVMSG ${channel} :${lines[next++]}`);
    if (next >= lines.length) {
      session.write(`PING :${SEND_CONFIRM_TOKEN}`);
      return;
    }
    timer = setTimeout(writeNext, next < PRIVMSG_BURST ? 0 : paceMs);
  };
  writeNext();
  return () => clearTimeout(timer);
}

/**
 * Join the first channel as the send nick, post the text as PRIVMSG lines, and quit once the server confirms them. Fails
 * when the join is not confirmed within the timeout, when the server refuses a line, or when it never confirms.
 */
export async function sendIrc(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  options: { timeoutMs?: number; paceMs?: number } = {},
): Promise<NotificationResult> {
  const settings = ircSettings(env);
  if (!settings) return { platform: "irc", success: false, error: SETTINGS_ERROR };
  const channel = settings.channels[0];
  const text = splitForIrc(payload.message);
  const lines = text.length > IRC_MAX_PRIVMSG_LINES ? [...text.slice(0, IRC_MAX_PRIVMSG_LINES - 1), "[message truncated]"] : text;
  // The send connection never gives the main nick's password to NickServ: its own nick is not the one that owns it.
  const sendSettings: IrcSettings = { ...settings, nickservPassword: undefined };
  const timeout = AbortSignal.timeout(options.timeoutMs ?? SEND_TIMEOUT_MS);
  const pace = options.paceMs ?? PRIVMSG_PACE_MS;
  for (let attempt = 0; ; attempt++) {
    const nick = sendNick(settings.nick, attempt);
    let posted = false;
    let confirmed = false;
    let refused: string | undefined;
    let stopPacing = () => {};
    try {
      await runIrcSession(
        sendSettings,
        nick,
        (message, session) => {
          if (confirmed || refused !== undefined) return;
          if (!posted) {
            if (JOIN_REFUSED_CODES.has(message.command) && sameName(message.params[1], channel)) {
              refused = message.command;
              session.quit("join refused");
              return;
            }
            if (message.command !== "JOIN") return;
            if (!sameName(nickOf(message.prefix), session.nick) || !sameName(message.params[0], channel)) return;
            posted = true;
            stopPacing = postLines(session, channel, lines, pace);
            return;
          }
          if (message.command === "PONG" && message.params.includes(SEND_CONFIRM_TOKEN)) {
            confirmed = true;
            session.quit("sent");
          } else if (SEND_REFUSED_CODES.has(message.command) && sameName(message.params[1], channel)) {
            refused = message.command;
            stopPacing();
            session.quit("message refused");
          }
        },
        timeout,
        IDLE_TIMINGS,
      );
    } catch (error) {
      stopPacing();
      // The send nick is taken, most likely by a send still in progress: one retry under the next send nick.
      if (attempt === 0 && String(error).includes("(433)")) continue;
      return { platform: "irc", success: false, error: `irc send failed: ${String(error)}` };
    }
    stopPacing();
    if (refused !== undefined) {
      const stage = posted ? "message" : "join";
      return { platform: "irc", success: false, error: `irc send failed: the channel refused the ${stage} (${refused})` };
    }
    if (!posted) return { platform: "irc", success: false, error: "irc send timed out waiting for the channel join" };
    if (!confirmed) {
      return { platform: "irc", success: false, error: "irc send was not confirmed by the server before the timeout" };
    }
    return { platform: "irc", success: true };
  }
}

export const ircAdapter: PlatformAdapter = {
  id: "irc",
  send: (payload) => sendIrc(payload),
  async startInbound(onMessage, signal, log) {
    const settings = ircSettings();
    if (!settings) {
      log(`ERROR: ${SETTINGS_ERROR}`);
      return;
    }
    await runIrcInbound({ settings, onMessage, signal, log });
  },
};
