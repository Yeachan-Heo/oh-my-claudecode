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
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** Text bytes in one PRIVMSG line; the rest of the 512 byte IRC line is protocol overhead. */
export declare const IRC_MAX_PRIVMSG_BYTES = 450;
/** A send posts at most this many lines; a longer text ends in a marker line, so the server's flood limit cannot cut it silently. */
export declare const IRC_MAX_PRIVMSG_LINES = 8;
/** Silence on a connection before the client asks the server with its own PING, and the further silence that drops it. */
export interface IrcIdleTimings {
    pingMs: number;
    deadMs: number;
}
export interface IrcSettings {
    server: string;
    port: number;
    tls: boolean;
    nick: string;
    channels: string[];
    serverPassword?: string;
    nickservPassword?: string;
}
export declare function ircSettings(env?: NodeJS.ProcessEnv): IrcSettings | null;
/** Split text into PRIVMSG payloads: one per line, each at most IRC_MAX_PRIVMSG_BYTES bytes, never inside a character. */
export declare function splitForIrc(text: string): string[];
export interface IrcMessage {
    prefix?: string;
    command: string;
    params: string[];
    /** IRCv3 message tags, present only on a line that carries them. */
    tags?: Map<string, string>;
}
/** Parse one IRC line (without CRLF): optional ":prefix", the command, and the parameters; a trailing ":x" is one parameter. */
export declare function parseIrcLine(line: string): IrcMessage | null;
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
/** Run the listener until the signal aborts. A connection that ends on its own is reopened after the first pause. */
export declare function runIrcInbound(options: IrcInboundOptions): Promise<void>;
/**
 * Join the first channel as the send nick, post the text as PRIVMSG lines, and quit once the server confirms them. Fails
 * when the join is not confirmed within the timeout, when the server refuses a line, or when it never confirms.
 */
export declare function sendIrc(payload: NotificationPayload, env?: NodeJS.ProcessEnv, options?: {
    timeoutMs?: number;
    paceMs?: number;
}): Promise<NotificationResult>;
export declare const ircAdapter: PlatformAdapter;
