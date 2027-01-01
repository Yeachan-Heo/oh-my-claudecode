/**
 * Tlon adapter (Urbit ships, Eyre channel API). Settings: OMC_TLON_URL (the ship's base URL; https, or http for a ship on
 * the local network), OMC_TLON_SHIP (the bot's own ship, e.g. ~zod), OMC_TLON_CODE (the ship's +code, used to log in),
 * OMC_TLON_TARGET (the ship whose direct messages carry the notifications). Inbound reads direct messages from the chat
 * firehose (app chat, path /v3); group chat is not read. Wire facts follow openclaw extensions/tlon (MIT):
 * src/urbit/auth.ts, src/urbit/channel-ops.ts, src/urbit/sse-client.ts and src/urbit/send.ts.
 */

import { randomUUID } from "node:crypto";
import type { NotificationPayload, NotificationResult } from "../types.js";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";
import { deliver, openClaimStore } from "../delivery-claims.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { pairRefusedSender } from "./webhook-channel.js";

const RETRY_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
const CHAT_APP = "chat";
const CHAT_FIREHOSE_PATH = "/v3";
/** How far the ship's clock may run behind this host: a message sent this long before the subscription still counts as new. */
const CLOCK_SKEW_MS = 60_000;
/** The @da value of the unix epoch. An @da counts 2^64 units per second from it. */
const DA_UNIX_EPOCH = 170141184475152167957503069145530368000n;
const SHIP_NAME = /^~[a-z-]+$/;

export interface TlonSettings {
  url?: string;
  ship?: string;
  code?: string;
  target?: string;
}

type Action = Record<string, unknown>;

/** The ship name with its tilde: "zod" and "~zod" both read as "~zod". */
function shipName(value: string | undefined): string | undefined {
  const name = value?.trim().replace(/^~/, "").toLowerCase();
  return name ? `~${name}` : undefined;
}

/** The origin of an http or https URL, or undefined for anything else. */
function baseUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export function tlonSettings(env: NodeJS.ProcessEnv = process.env): TlonSettings {
  return {
    url: baseUrl(env.OMC_TLON_URL),
    ship: shipName(env.OMC_TLON_SHIP),
    code: env.OMC_TLON_CODE?.trim() || undefined,
    target: shipName(env.OMC_TLON_TARGET),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function inlineText(item: unknown): string {
  if (typeof item === "string") return item;
  const record = asRecord(item);
  if (!record) return "";
  if (typeof record.ship === "string") return record.ship;
  const href = asRecord(record.link)?.href;
  if (typeof href === "string") return href;
  return "break" in record ? "\n" : "";
}

/** The text of a story: the inline items of each verse, one verse per line. Other verse kinds carry no text here. */
export function tlonStoryText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((verse) => {
      const inline = asRecord(verse)?.inline;
      return Array.isArray(inline) ? inline.map(inlineText).join("") : "";
    })
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * The id, sender and text of one chat firehose event that is a direct message from another ship, or null for group chat,
 * the ship's own messages and messages without text.
 */
export function tlonDirectMessage(
  event: unknown,
  ownShip: string,
): { messageId: string; sender: string; text: string } | null {
  const envelope = asRecord(event);
  const essay = asRecord(asRecord(asRecord(envelope?.response)?.add)?.essay);
  const id = envelope?.id;
  const whom = envelope?.whom;
  if (typeof id !== "string" || typeof whom !== "string" || !SHIP_NAME.test(whom)) return null;
  if (typeof essay?.author !== "string" || essay.author === ownShip) return null;
  const text = tlonStoryText(essay.content);
  return text === "" ? null : { messageId: id, sender: essay.author, text };
}

/** When the author wrote a chat event, in ms since the epoch, or undefined when the event carries no such time. */
function tlonSentAt(event: unknown): number | undefined {
  const sent = asRecord(asRecord(asRecord(asRecord(event)?.response)?.add)?.essay)?.sent;
  return typeof sent === "number" ? sent : undefined;
}

/** The @ud text of the @da of `ms`, the form Tlon writs carry in their id: decimal digits grouped by threes with dots. */
export function tlonDaUd(ms: number): string {
  return (DA_UNIX_EPOCH + ((BigInt(ms) << 64n) / 1000n)).toString().replace(/\B(?=(\d{3})+$)/g, ".");
}

interface ChannelEvent {
  /** The SSE id of the event: the value an ack names. */
  eventId: number | null;
  body: Record<string, unknown>;
}

function parseFrame(frame: string): ChannelEvent | undefined {
  let eventId: number | null = null;
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("id:")) {
      const value = line.slice(3).trim();
      eventId = /^\d+$/.test(value) ? Number(value) : null;
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).trimStart());
    }
  }
  if (data.length === 0) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(data.join("\n"));
  } catch {
    throw new Error("Tlon event was not JSON");
  }
  const record = asRecord(body);
  return record ? { eventId, body: record } : undefined;
}

/**
 * One Eyre channel: a login cookie and a channel id. Actions go in a PUT on the channel; events come on a GET event
 * stream of the same channel.
 */
class TlonChannel {
  private readonly channelId = `${Math.floor(Date.now() / 1000)}-${randomUUID()}`;
  private lastActionId = 0;

  private constructor(
    private readonly baseUrl: string,
    private readonly cookie: string,
    readonly ship: string,
  ) {}

  /** Logs in with the +code and returns a channel. The code and the cookie never reach an error message. */
  static async open(settings: { url: string; ship: string; code: string }): Promise<TlonChannel> {
    const response = await fetch(`${settings.url}/~/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: settings.code }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const setCookie = response.headers.get("set-cookie") ?? "";
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) throw new Error(`Tlon login failed with status ${response.status}`);
    const cookie = /urbauth-~[^=;,\s]+=[^;,\s]+/.exec(setCookie)?.[0];
    if (!cookie) throw new Error("Tlon login returned no session cookie");
    return new TlonChannel(settings.url, cookie, settings.ship);
  }

  private get bareShip(): string {
    return this.ship.slice(1);
  }

  private nextActionId(): number {
    this.lastActionId += 1;
    return this.lastActionId;
  }

  private async put(actions: Action[]): Promise<void> {
    const response = await fetch(`${this.baseUrl}/~/channel/${this.channelId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: this.cookie },
      body: JSON.stringify(actions),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) throw new Error(`Tlon channel request failed with status ${response.status}`);
  }

  subscribeChatFirehose(): Promise<void> {
    return this.put([
      {
        id: this.nextActionId(),
        action: "subscribe",
        ship: this.bareShip,
        app: CHAT_APP,
        path: CHAT_FIREHOSE_PATH,
      },
    ]);
  }

  /** Sends one poke to the ship's own app and returns the action id the confirmation carries. */
  async poke(mark: string, json: unknown): Promise<number> {
    const id = this.nextActionId();
    await this.put([{ id, action: "poke", ship: this.bareShip, app: CHAT_APP, mark, json }]);
    return id;
  }

  ack(eventId: number): Promise<void> {
    return this.put([{ id: this.nextActionId(), action: "ack", "event-id": eventId }]);
  }

  /** Deletes the channel on the ship. */
  close(): Promise<void> {
    return this.put([{ action: "delete" }]);
  }

  /** The events of the channel's stream, until the stream ends, fails or the signal aborts. */
  async *events(signal: AbortSignal): AsyncGenerator<ChannelEvent> {
    const response = await fetch(`${this.baseUrl}/~/channel/${this.channelId}`, {
      headers: { Accept: "text/event-stream", Cookie: this.cookie },
      signal,
    });
    if (!response.ok || response.body === null) {
      throw new Error(`Tlon event stream failed with status ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        pending += decoder.decode(value, { stream: true });
        let end = pending.indexOf("\n\n");
        while (end >= 0) {
          const event = parseFrame(pending.slice(0, end));
          pending = pending.slice(end + 2);
          if (event) yield event;
          end = pending.indexOf("\n\n");
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}

export interface TlonInboundOptions {
  settings: { url: string; ship: string; code: string };
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  /** Called with the sender id of each live direct message the gate refuses: the pairing hook. */
  refused?: (senderId: string) => void;
  /** Root of the omc state. The handled message ids live under `<stateRoot>/channels/tlon/<ship>`. */
  stateRoot: string;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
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

/**
 * One channel: subscribe to the chat firehose and hand each allowed direct message to the handler once, acking every event.
 * A message id is claimed on disk before the handler runs, so a replay after a restart is not handled again.
 */
async function receiveDirectMessages(options: TlonInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed, refused, stateRoot } = options;
  const claims = openClaimStore(stateRoot, "tlon", settings.ship.slice(1));
  const channel = await TlonChannel.open(settings);
  // A message written more than CLOCK_SKEW_MS before this moment is history replayed on connect, and never starts pairing.
  const subscribedAt = Date.now() - CLOCK_SKEW_MS;
  await channel.subscribeChatFirehose();
  for await (const event of channel.events(signal)) {
    if (event.body.response === "quit") throw new Error("Tlon chat subscription ended");
    if (event.body.response === "subscribe" && event.body.err !== undefined) {
      throw new Error("Tlon chat subscription failed");
    }
    const message = event.body.response === "diff" ? tlonDirectMessage(event.body.json, settings.ship) : null;
    if (message && !senderAllowed(message.sender)) {
      const sentAt = tlonSentAt(event.body.json);
      if (refused && sentAt !== undefined && sentAt >= subscribedAt) refused(message.sender);
    } else if (message) {
      try {
        const result = deliver(claims, message.messageId, () => {
          onMessage({
            platform: "tlon",
            chat: message.sender,
            senderId: message.sender,
            sender: message.sender,
            messageId: message.messageId,
            text: message.text,
          });
        });
        if (result.outcome === "unknown") {
          log(`WARN: Tlon message not handled: ${result.error ?? "an earlier run may have handled it"}`);
        }
      } catch (error) {
        log(`WARN: Tlon message not handled: ${errorText(error)}`);
      }
    }
    if (event.eventId !== null) await channel.ack(event.eventId);
  }
  throw new Error("Tlon event stream closed");
}

/** Keeps one channel open until the signal aborts; a failed or ended channel is opened again after RETRY_MS. */
export async function runTlonInbound(options: TlonInboundOptions): Promise<void> {
  const { signal, log } = options;
  while (!signal.aborted) {
    try {
      await receiveDirectMessages(options);
    } catch (error) {
      if (!signal.aborted) log(`WARN: Tlon connection failed: ${errorText(error)}`);
    }
    if (signal.aborted) return;
    await sleep(RETRY_MS, signal);
  }
}

/**
 * Sends the notification as a direct message to OMC_TLON_TARGET: a login, one poke, then the ship's confirmation on the
 * event stream. The channel is deleted afterwards. The whole exchange is bounded by REQUEST_TIMEOUT_MS.
 */
export async function sendTlon(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NotificationResult> {
  const settings = tlonSettings(env);
  if (!settings.url || !settings.ship || !settings.code || !settings.target) {
    return {
      platform: "tlon",
      success: false,
      error: "OMC_TLON_URL, OMC_TLON_SHIP, OMC_TLON_CODE and OMC_TLON_TARGET must be set",
    };
  }
  const sentAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let channel: TlonChannel | undefined;
  try {
    channel = await TlonChannel.open({ url: settings.url, ship: settings.ship, code: settings.code });
    const pokeId = await channel.poke("chat-dm-action", {
      ship: settings.target,
      diff: {
        id: `${settings.ship}/${tlonDaUd(sentAt)}`,
        delta: {
          add: {
            memo: { content: [{ inline: [payload.message] }], author: settings.ship, sent: sentAt },
            kind: null,
            time: null,
          },
        },
      },
    });
    for await (const event of channel.events(controller.signal)) {
      if (event.body.response !== "poke" || event.body.id !== pokeId) continue;
      if (event.body.err !== undefined) {
        return { platform: "tlon", success: false, error: `Tlon poke failed: ${String(event.body.err)}` };
      }
      return { platform: "tlon", success: true };
    }
    return { platform: "tlon", success: false, error: "Tlon event stream closed before the poke was confirmed" };
  } catch (error) {
    return {
      platform: "tlon",
      success: false,
      error: controller.signal.aborted ? "Tlon send timed out" : `Tlon send failed: ${errorText(error)}`,
    };
  } finally {
    clearTimeout(timer);
    await channel?.close().catch(() => undefined);
  }
}

export const tlonAdapter: PlatformAdapter = {
  id: "tlon",
  send: (payload) => sendTlon(payload),
  async startInbound(onMessage, signal, log) {
    const settings = tlonSettings();
    if (!settings.url || !settings.ship || !settings.code) {
      log("ERROR: Tlon listener not started: OMC_TLON_URL, OMC_TLON_SHIP and OMC_TLON_CODE are required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await runTlonInbound({
      settings: { url: settings.url, ship: settings.ship, code: settings.code },
      onMessage,
      signal,
      log,
      senderAllowed: (senderId) => senderAllowed("tlon", senderId),
      refused: pairRefusedSender(tlonAdapter, log),
      stateRoot: getGlobalOmcStateRoot(),
    });
  },
};
