/**
 * Chat platform adapters. A platform is an adapter with an id: it sends notifications, and optionally receives
 * messages. The built-in adapters and any registered ones are looked up by id; a platform is active when its
 * switch OMC_<ID>=1 is set (the id upper-cased, with dashes as underscores).
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import { BUILTIN_PLATFORM_ADAPTERS } from "./builtin.js";

/** What became of one inbound message: accepted when a route or a reply took it, with the session it went to when known. */
export interface InboundDisposition {
  accepted: boolean;
  sessionId?: string;
  /** The pane the message was routed to, when a route accepted it. */
  paneId?: string;
}

/**
 * Receives one inbound message and returns what became of it: an InboundDisposition, or a promise of one. The caller
 * applies the sender gate, deduplication and routing. An adapter that does not need the result ignores it. The return
 * type is unknown so that any handler still fits; an adapter checks the value it gets back before it relies on it.
 *
 * A durable handler is synchronous: it writes to the queue before it returns, and a throw is how a webhook learns that
 * the message was not stored.
 */
export type InboundHandler = (message: InboundMessage) => unknown;

/** Final outcome of a durable inbound message. A message whose reply failed is retried by the queue and gets none. */
export type PromptOutcome = "delivered" | "dropped";

export interface PlatformAdapter {
  /** Platform id: the value of the route `platform` field and of the notification platform name. */
  readonly id: string;
  /**
   * Set on adapters that receive HTTP webhooks: each inbound message is written to the durable queue before the webhook
   * is answered, and the poll loop hands it to the reply path later.
   */
  readonly durableInbound?: true;
  /** Durable inbound only: awaited before the message is handled; false drops it. */
  readonly beforePrompt?: (message: InboundMessage) => Promise<boolean>;
  /** Durable inbound only: awaited once the message is delivered or dropped for good. */
  readonly onPromptSettled?: (message: InboundMessage, outcome: PromptOutcome) => Promise<void>;
  /** Deliver one notification. Errors are reported in the result, never thrown. */
  send(payload: NotificationPayload): Promise<NotificationResult>;
  /** Reply in the chat an inbound message came from, through the adapter's own transport. Absent when the adapter cannot reply in a chat; the caller then sends nothing. */
  replyInChat?(message: InboundMessage, text: string): Promise<NotificationResult>;
  /** Receive messages until `signal` aborts. Only adapters that take input implement it. */
  startInbound?(onMessage: InboundHandler, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  /** False when a pairing code must not be issued for this adapter, because its sender is not a single person. */
  readonly allowsPairing?: boolean;
  /**
   * Sends text to one conversation, named by its chat id (`InboundMessage.chat`). With `replyTo` the text answers that
   * inbound message; without it the text starts a new message. Errors are reported in the result.
   */
  sendToChat?(chat: string, text: string, replyTo?: ReplyTarget): Promise<NotificationResult>;
  /** Sends one media file to a conversation, with the same `replyTo` rule as sendToChat. Errors are reported in the result, never thrown. */
  sendMediaToChat?(chat: string, media: ChatMedia, replyTo?: ReplyTarget): Promise<NotificationResult>;
  /** Scheduled sends may start a conversation with no message from the user first. Off unless set to true. */
  canColdSend?: boolean;
}

/** A file to send to a chat: its kind as the adapter names it, and either an https URL the platform fetches or the bytes. */
export type ChatMedia = { kind: string; url: string } | { kind: string; bytes: Buffer };

/** The inbound message a reply answers, by its platform id. Only a platform with passive replies uses it. */
export interface ReplyTarget {
  messageId: string;
}

/** An adapter that answers in a chat by its chat id: the group persona and the schedules need it. */
export type ChatAdapter = PlatformAdapter & { sendToChat: NonNullable<PlatformAdapter["sendToChat"]> };

let adapters: Map<string, PlatformAdapter> | undefined;

/**
 * The adapters by id, filled with the built-in ones on first use. builtin.ts imports the adapters, and they reach this module
 * again through the config module, so a load-time fill would read the built-in list while builtin.ts may still be loading.
 */
function adapterMap(): Map<string, PlatformAdapter> {
  if (adapters === undefined) {
    const filled = new Map<string, PlatformAdapter>();
    for (const adapter of BUILTIN_PLATFORM_ADAPTERS) filled.set(adapter.id, adapter);
    adapters = filled;
  }
  return adapters;
}

/** Add an adapter under its id. A second adapter with the same id replaces the first. */
export function registerPlatform(adapter: PlatformAdapter): void {
  adapterMap().set(adapter.id, adapter);
}

export function platformAdapter(id: string): PlatformAdapter | undefined {
  return adapterMap().get(id);
}

export function platformAdapters(): PlatformAdapter[] {
  return [...adapterMap().values()];
}

/** The adapter with this id when it can answer in a chat by chat id. */
export function chatAdapter(id: string): ChatAdapter | undefined {
  const adapter = platformAdapter(id);
  return adapter?.sendToChat ? (adapter as ChatAdapter) : undefined;
}

/** The environment switch of a platform: OMC_<ID>, with dashes read as underscores. */
export function platformSwitchName(id: string): string {
  return `OMC_${id.toUpperCase().replace(/-/g, "_")}`;
}

/** Each chat adapter's OMC_<ID> switch and its OMC_<ID>_* settings: what a session-end notification needs to reach the adapter. */
export function chatAdapterEnvironment(): NodeJS.ProcessEnv {
  const prefixes = platformAdapters().map((adapter) => platformSwitchName(adapter.id));
  return Object.fromEntries(
    Object.keys(process.env)
      .filter((key) => prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}_`)))
      .map((key) => [key, process.env[key]] as const),
  );
}

/** Only the OMC_<ID> switches. They decide which chat adapters are configured, so the callback action reads the same decision as the notification action without the adapters' settings. */
export function chatAdapterSwitches(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    platformAdapters().flatMap((adapter) => {
      const name = platformSwitchName(adapter.id);
      return process.env[name] === undefined ? [] : [[name, process.env[name]] as const];
    }),
  );
}

/** An adapter is active when its switch is set to 1. */
export function isAdapterActivated(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return platformAdapter(id) !== undefined && env[platformSwitchName(id)] === "1";
}
