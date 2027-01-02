/**
 * Chat routes for reply listening. A message in a routed chat that is not a reply to a notification goes to the
 * pane (or session) its route names. This module is pure: no network, no tmux, and no clock except the injected one.
 */

import type { ReplyRoute } from "./types.js";
import { platformAdapter } from "./platforms/registry.js";

const ROUTE_PLATFORMS: readonly string[] = ["telegram", "discord-bot", "slack-bot", "feishu"];
const DEFAULT_HISTORY_LIMIT = 50;
/** Lark groups keep fewer waiting messages: the injected context is short by design. */
const DEFAULT_FEISHU_HISTORY_LIMIT = 8;
const DEFAULT_MAX_INJECT_CHARS = 4000;

/** One chat message as the listener sees it, after the platform specific parsing. */
export interface InboundMessage {
  platform: ReplyRoute["platform"];
  chat: string;
  thread?: string;
  senderId: string;
  /** Id of the message this one replies to, when the platform reports it */
  replyTo?: string;
  /** Display name of the sender, used in the injected text */
  sender: string;
  messageId: string;
  text: string;
  /**
   * Saved file parts of the message, such as "[attachment: <path>]". They follow the text of the injection they belong to
   * and are never cut to the length limit. Set by the reply listener, never by a platform.
   */
  attachments?: string[];
  /** The message replies to a message of this bot account; in a conversation this counts as a mention */
  replyToBot?: boolean;
  /** Feishu/Lark: the app that received the message; a route with an appId only takes messages of that app */
  appId?: string;
  /** The message comes from a group conversation, not a private one; the group persona prefixes the sender name */
  group?: boolean;
  /** The message names this bot account (a Telegram @username mention or text mention, or a Lark mention of the bot's open_id); this counts as a mention, a mention of anyone else does not */
  mentionsBot?: boolean;
  /** When the platform says the message was sent, in epoch milliseconds */
  sentAt?: number;
  /**
   * Id of the durable queue row the message was read from. Set by the reply listener, never by a platform: the row is
   * settled once the message is injected or dropped for good, and failed back to the queue when its injection fails.
   */
  row?: number;
  /**
   * The recipient the message was first attempted for. Set by the reply listener at that attempt, never by a platform, so
   * a retry reaches the same task or pane even when the sender has selected another task since.
   */
  recipient?: RouteRecipient;
}

/** A named chat task, as its sender addressed it: the name, and the pane and tmux server it ran on then. */
export interface TaskRecipient {
  kind: "task";
  name: string;
  paneId: string;
  server: string;
}

/** The pane of a route, as it was when the message was first attempted. */
export interface PaneRecipient {
  kind: "pane";
  paneId: string;
}

/** Where a routed message is typed: the named task of its sender, or the pane of its route. */
export type RouteRecipient = TaskRecipient | PaneRecipient;

/** Reads a recipient stored with a queue row; anything that is not one is no recipient. */
export function parseRouteRecipient(value: unknown): RouteRecipient | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "pane" && typeof value.paneId === "string") return { kind: "pane", paneId: value.paneId };
  if (
    value.kind === "task" &&
    typeof value.name === "string" &&
    typeof value.paneId === "string" &&
    typeof value.server === "string"
  ) {
    return { kind: "task", name: value.name, paneId: value.paneId, server: value.server };
  }
  return undefined;
}

/** A message matched to the route that covers it. */
export interface RouteMatch {
  route: ReplyRoute;
  /** Conversation key: the unit of activation, history and debounce; it names the route, so two routes of one chat never share one */
  key: string;
  /** Pane that receives the injection; null when the route's session has no pane yet */
  paneId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function idString(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  throw new Error(`${field} must be a non-empty id`);
}

export function idList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((item, index) => idString(item, `${field}[${index}]`));
}

export function positiveInt(value: unknown, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

function parseRoute(entry: unknown, index: number): ReplyRoute {
  const field = `notifications.reply.routes[${index}]`;
  if (!isRecord(entry)) throw new Error(`${field} must be an object`);

  const platform = entry.platform as ReplyRoute["platform"];
  if (typeof platform !== "string" || (!ROUTE_PLATFORMS.includes(platform) && platformAdapter(platform) === undefined)) {
    throw new Error(`${field}.platform must be one of ${ROUTE_PLATFORMS.join(", ")} or a registered chat adapter`);
  }

  if (!isRecord(entry.target)) throw new Error(`${field}.target must be an object`);
  const { pane, session } = entry.target;
  if ((pane === undefined) === (session === undefined)) {
    throw new Error(`${field}.target needs exactly one of pane or session`);
  }
  const target = pane !== undefined
    ? { pane: idString(pane, `${field}.target.pane`) }
    : { session: idString(session, `${field}.target.session`) };

  const scope = entry.scope ?? "chat";
  if (scope !== "chat" && scope !== "thread" && scope !== "sender") {
    throw new Error(`${field}.scope must be chat, thread or sender`);
  }

  const thread = entry.thread === undefined ? undefined : idString(entry.thread, `${field}.thread`);
  if (scope === "thread" && thread === undefined) {
    throw new Error(`${field}: scope "thread" needs a thread`);
  }
  // The Lark reply path carries no thread id, so a thread route could never match: it is refused
  if (platform === "feishu" && thread !== undefined) {
    throw new Error(`${field}: a Lark route cannot name a thread (the Lark reply path has no thread id)`);
  }

  // A Lark route names its app: the same chat is read through one app only.
  const appId = platform === "feishu" ? idString(entry.appId, `${field}.appId`) : undefined;

  // Every route needs a sender check: an empty allowFrom would open the chat to anyone who can write to it.
  const allowFrom = idList(entry.allowFrom, `${field}.allowFrom`);
  if (allowFrom.length === 0) throw new Error(`${platform} route needs allowFrom (${field})`);

  const activation = entry.activation ?? "mention";
  if (activation !== "mention" && activation !== "always") {
    throw new Error(`${field}.activation must be mention or always`);
  }

  const mentionPatterns = entry.mentionPatterns === undefined ? [] : entry.mentionPatterns;
  if (!Array.isArray(mentionPatterns) || !mentionPatterns.every((item) => typeof item === "string")) {
    throw new Error(`${field}.mentionPatterns must be an array of strings`);
  }
  mentionPatterns.forEach((pattern, patternIndex) => {
    try {
      new RegExp(pattern);
    } catch {
      throw new Error(`${field}.mentionPatterns[${patternIndex}] is not a valid regular expression`);
    }
  });

  // Slack events carry no reply-to-bot signal here, so a mention route on Slack needs a pattern to match.
  if (platform === "slack-bot" && activation === "mention" && mentionPatterns.length === 0) {
    throw new Error(`${field}: a slack-bot route with activation mention needs mentionPatterns`);
  }

  const defaultHistoryLimit = platform === "feishu" ? DEFAULT_FEISHU_HISTORY_LIMIT : DEFAULT_HISTORY_LIMIT;
  return {
    platform,
    ...(appId !== undefined ? { appId } : {}),
    chat: idString(entry.chat, `${field}.chat`),
    thread,
    target,
    scope,
    allowFrom,
    activation,
    mentionPatterns: mentionPatterns as string[],
    historyLimit: positiveInt(entry.historyLimit, defaultHistoryLimit, `${field}.historyLimit`),
    maxInjectChars: positiveInt(entry.maxInjectChars, DEFAULT_MAX_INJECT_CHARS, `${field}.maxInjectChars`),
    visibleReplies: "auto",
  };
}

/**
 * Validate the `notifications.reply.routes` array of .omc-config.json. Throws on the first invalid route, so a
 * misconfigured route never runs with a weaker check than the one written.
 */
export function parseReplyRoutes(raw: unknown): ReplyRoute[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("notifications.reply.routes must be an array");
  const routes = raw.map((entry, index) => parseRoute(entry, index));
  const bindings = new Set<string>();
  for (const route of routes) {
    if (route.platform !== "feishu") continue;
    const binding = `${route.appId}|${route.chat}`;
    if (bindings.has(binding)) {
      throw new Error("notifications.reply.routes: two routes for one Lark app and chat; keep one");
    }
    bindings.add(binding);
  }
  return routes;
}

/** Key of the conversation a message belongs to, for the scope of its route. */
export function conversationKey(message: InboundMessage, scope: ReplyRoute["scope"]): string {
  let key = `${message.platform}:${message.chat}`;
  if (scope !== "chat" && message.thread !== undefined) key += `:thread:${message.thread}`;
  if (scope === "sender") key += `:sender:${message.senderId}`;
  return key;
}

/**
 * Name of a route in the conversation keys: its position in the configured list and what it covers. Two routes of one
 * chat then keep apart their history, debounce and activation mode, and an edited route does not inherit another's state.
 */
function routeName(index: number, route: ReplyRoute): string {
  const target = route.target.pane !== undefined ? `pane=${route.target.pane}` : `session=${route.target.session}`;
  return `route:${index}:${route.platform}:${route.chat}:thread=${route.thread ?? ""}:${target}`;
}

/**
 * The first route that covers the message: same platform and chat, same thread when the route names one, and the
 * sender is in its allowFrom. `paneOfSession` resolves a session target to the pane of its latest registry entry.
 * The covering route decides even when it has no pane (paneId null): a later route never takes the message.
 * Returns null when no route covers the message, which leaves the message to the reply path.
 */
export function resolveRoute(
  message: InboundMessage,
  routes: readonly ReplyRoute[],
  paneOfSession: (sessionId: string) => string | undefined,
): RouteMatch | null {
  for (const [index, route] of routes.entries()) {
    if (route.platform !== message.platform || route.chat !== message.chat) continue;
    if (route.appId !== undefined && route.appId !== message.appId) continue;
    if (route.thread !== undefined && route.thread !== message.thread) continue;
    if (!route.allowFrom.includes(message.senderId)) continue;

    // An empty pane id is no pane: a session registered without a tmux pane reports "", which must not reach the pane calls.
    const paneId = route.target.pane ?? (paneOfSession(route.target.session ?? "") || null);
    const key = `${routeName(index, route)}|${conversationKey(message, route.scope)}`;
    return { route, key, paneId };
  }
  return null;
}

/** A message is not repeated within this window (a platform may redeliver an update after a restart). */
const DEDUP_TTL_MS = 20 * 60 * 1000;
const DEDUP_LIMIT = 5000;
/** At most this many /stop marks are kept; the least recently set one goes first. */
const STOP_MARK_LIMIT = 256;
const DEFAULT_DEBOUNCE_MS = 1500;

/** Debounce of one sender's texts in one conversation: OMC_REPLY_DEBOUNCE_MS, default 1500 ms. */
export function debounceMsFromEnv(): number {
  const raw = process.env.OMC_REPLY_DEBOUNCE_MS;
  if (raw === undefined || !/^\d+$/.test(raw)) return DEFAULT_DEBOUNCE_MS;
  return Number(raw);
}

/**
 * Texts of one conversation that are delivered together, joined by " / " (a sanitized reply has no newline). `attempts`
 * counts the failed injections of these messages before this batch; it is 0 for a batch that was never put back.
 */
export interface InboundBatch {
  match: RouteMatch;
  messages: InboundMessage[];
  text: string;
  attempts: number;
  /**
   * Set on a batch put back after its injection failed: the injection decided then, typed as it is. `messages` are the
   * messages it carries (its context, then its mention), so the batch is addressed by its mention, see `addressee`.
   */
  decided?: Injection;
  /** A command that acts at once (see isUrgentCommand); the batcher sets it when it releases the batch. */
  urgent?: boolean;
}

interface PendingBatch {
  match: RouteMatch;
  messages: InboundMessage[];
  dueAt: number;
  urgent?: boolean;
}

/** Batches put back after a failed delivery; they are released in order once `dueAt` has passed. */
interface HeldBatch {
  dueAt: number;
  batches: InboundBatch[];
}

/** A /stop that really interrupts its session, with the recipient it is typed to when that is known. */
export interface InterruptingStop {
  recipient?: RouteRecipient;
}

/**
 * The latest /stop that interrupted a sender's session for one recipient: the texts of that sender accepted before it are
 * dropped.
 */
interface StopMark {
  key: string;
  recipient: RouteRecipient | undefined;
  /** The highest queue row of such a /stop */
  row: number | undefined;
  /** The acceptance order of the latest such /stop */
  order: number;
}

/**
 * Drops repeated messages and debounces the texts of one sender in one conversation. A text that starts with "/"
 * is a command: it is not debounced, and with `slashKeepsOrder` the texts of its sender that still wait go out first.
 * A text whose recipient differs from the waiting texts of its sender does not join them. A /stop that interrupts also drops
 * the texts of its sender that were accepted before it, also when they come back later. Time comes from the injected
 * clock, so tests drive it.
 */
export class InboundBatcher {
  private readonly seen = new Map<string, number>();
  private readonly pending = new Map<string, PendingBatch>();
  private readonly immediate: PendingBatch[] = [];
  private readonly held = new Map<string, HeldBatch>();
  private readonly dropped: InboundBatch[] = [];
  private readonly context: InboundBatch[] = [];
  private readonly stops: StopMark[] = [];
  private readonly acceptOrder = new WeakMap<InboundMessage, number>();
  private accepted = 0;

  constructor(
    private readonly options: {
      debounceMs: number;
      now: () => number;
      /** Whether a command keeps its place after the sender's earlier texts (named chat tasks on). */
      slashKeepsOrder?: () => boolean;
      /**
       * The /stop that really interrupts the session of this message, or null. Only then its sender's waiting texts for the
       * same recipient are dropped, and the /stop is urgent (see isUrgentCommand). Off when not given.
       */
      stopInterrupts?: (message: InboundMessage, match: RouteMatch) => InterruptingStop | null;
    },
  ) {}

  /** Number of remembered message ids. */
  get dedupSize(): number {
    return this.seen.size;
  }

  /**
   * Routed messages not delivered yet: waiting for their debounce, due now, or put back after a failed delivery; and the
   * batches /stop dropped or handed out as context, until deliverRoutedMessages takes them. A listener holding any of them
   * is not idle, so a handoff does not drop them.
   */
  get waiting(): number {
    return this.pending.size + this.immediate.length + this.held.size + this.dropped.length + this.context.length;
  }

  /** Adds a routed message. Returns false when the message id was seen within the dedup window. */
  push(message: InboundMessage, match: RouteMatch): boolean {
    if (!this.accept(message)) return false;
    this.enqueue(message, match);
    return true;
  }

  /** Records the message id. Returns false when the id was seen within the dedup window; the message is then a repeat. */
  accept(message: InboundMessage): boolean {
    return this.remember(dedupKey(message), this.options.now());
  }

  /** Forgets the message id, so a copy of the message is accepted again: a message whose injection failed is retried. */
  forget(message: InboundMessage): void {
    this.seen.delete(dedupKey(message));
  }

  /**
   * Puts back a batch whose delivery did not happen. Put-back batches of one sender and conversation are released in
   * order once `dueAt` has passed, and nothing else of them is released before. A put-back injection keeps its decided
   * text and is typed as it is: it is not considered again, so its context is not repeated, and a message that arrives
   * meanwhile stays in the context of the next mention. The message ids stay remembered, so a redelivery of a put-back
   * message is still a repeat. A message that a /stop of its sender was accepted after is dropped, not put back.
   */
  requeue(batch: InboundBatch, dueAt: number): void {
    const { senderId } = addressee(batch);
    const key = batchKey(batch.match, senderId);
    const kept = this.dropFrom(batch, senderId, (message) => message.senderId === senderId && this.stoppedBy(key, message));
    if (kept === undefined) return;
    const held = this.held.get(key);
    if (held === undefined) {
      this.held.set(key, { dueAt, batches: [kept] });
      return;
    }
    held.batches.push(kept);
    held.dueAt = Math.max(held.dueAt, dueAt);
  }

  /**
   * Takes what /stop took since the last call. `dropped` are batches whose messages end without an injection; their sender
   * is told that its text was not delivered. `context` is the context of other senders that a dropped put-back injection
   * carried: it is context again, see ChatActivation.restore.
   */
  takeDropped(): { dropped: InboundBatch[]; context: InboundBatch[] } {
    return { dropped: this.dropped.splice(0), context: this.context.splice(0) };
  }

  /** Queues a message that was accepted: a command at once, a text after its debounce. */
  enqueue(message: InboundMessage, match: RouteMatch): void {
    const now = this.options.now();
    const key = batchKey(match, message.senderId);
    // Messages are ordered by acceptance, not by when the platform sent them: a message accepted later has a higher order,
    // and a queue row is assigned at acceptance too.
    const order = ++this.accepted;
    this.acceptOrder.set(message, order);
    if (message.text.startsWith("/")) {
      const stop = this.options.stopInterrupts?.(message, match) ?? null;
      if (stop !== null) this.markStop(key, stop, message.row, order);
      // A /stop that interrupts drops the texts of its sender that still wait for its recipient and were sent before it:
      // they must not be typed after it. A queued /stop (with a row) drops only the texts with a lower row, so a text sent
      // after it stays, also when the /stop comes back after a failed attempt and has its recipient. A /stop without a row
      // drops all of them, on its first attempt only.
      if (stop !== null && (message.row !== undefined || message.recipient === undefined)) {
        this.dropWaiting(match, message.senderId, stop, message.row);
      }
      const urgent = isUrgentCommand(message.text, stop !== null);
      // A command runs after the texts this sender sent before it. Those texts are due now, so they reach the task
      // that was selected when they were sent. An urgent command does not wait for them (see isUrgentCommand).
      const waiting = this.options.slashKeepsOrder?.() && !urgent ? this.pending.get(key) : undefined;
      if (waiting) {
        this.pending.delete(key);
        this.immediate.push(waiting);
      }
      this.immediate.push({ match, messages: [message], dueAt: now, urgent });
      return;
    }

    // A text accepted before a /stop of its sender is not typed after it, also when it comes back from the queue.
    if (this.stoppedBy(key, message)) {
      this.dropped.push(toBatch(match, [message], 0));
      return;
    }
    const batch = this.pending.get(key);
    if (batch && sameRecipient(batch.messages[0].recipient, message.recipient)) {
      batch.match = match;
      batch.messages.push(message);
      batch.dueAt = now + this.options.debounceMs;
      return;
    }
    if (batch) {
      // The waiting texts go out as they are, to the recipient they have: this text starts a batch of its own.
      this.pending.delete(key);
      this.immediate.push(batch);
    }
    this.pending.set(key, { match, messages: [message], dueAt: now + this.options.debounceMs });
  }

  /**
   * Drops the texts of one sender that wait for the recipient of its /stop: the ones in their debounce, the ones behind a
   * command (immediate), and the ones put back after a failure. With `stopRow` only the texts with a lower queue row are
   * dropped; without it all of them are. A put-back injection also carries the context of other senders: that context is not
   * dropped, it is handed out as `context`, and the sender's texts that stay go back as a batch of their own. Commands stay,
   * and so does a text for another recipient.
   */
  private dropWaiting(match: RouteMatch, senderId: string, stop: InterruptingStop, stopRow?: number): void {
    const key = batchKey(match, senderId);
    const drops = (message: InboundMessage): boolean =>
      message.senderId === senderId && (stopRow === undefined || (message.row !== undefined && message.row < stopRow));
    const waitingTexts = this.pending.get(key);
    if (waitingTexts && targetsStop(rememberedRecipient(waitingTexts.messages), stop)) {
      const stays = this.dropMessages(waitingTexts.match, waitingTexts.messages, drops);
      if (stays.length === 0) this.pending.delete(key);
      else waitingTexts.messages = stays;
    }
    for (const batch of this.immediate.splice(0)) {
      // A command stays where it is.
      if (
        batchKey(batch.match, batch.messages[0].senderId) !== key ||
        batch.messages[0].text.startsWith("/") ||
        !targetsStop(rememberedRecipient(batch.messages), stop)
      ) {
        this.immediate.push(batch);
        continue;
      }
      const stays = this.dropMessages(batch.match, batch.messages, drops);
      if (stays.length > 0) this.immediate.push({ ...batch, messages: stays });
    }
    const heldTexts = this.held.get(key);
    if (heldTexts === undefined) return;
    const kept: InboundBatch[] = [];
    for (const batch of heldTexts.batches) {
      if (addressee(batch).text.startsWith("/") || !targetsStop(rememberedRecipient(batch.messages, batch.decided), stop)) {
        kept.push(batch);
        continue;
      }
      const rest = this.dropFrom(batch, senderId, drops);
      if (rest !== undefined) kept.push(rest);
    }
    if (kept.length === 0) this.held.delete(key);
    else this.held.set(key, { dueAt: heldTexts.dueAt, batches: kept });
  }

  /** Moves the messages a /stop drops to `dropped`, and returns the ones that stay, in order. */
  private dropMessages(
    match: RouteMatch,
    messages: InboundMessage[],
    drops: (message: InboundMessage) => boolean,
  ): InboundMessage[] {
    const dropping = messages.filter(drops);
    if (dropping.length > 0) this.dropped.push(toBatch(match, dropping, 0));
    return messages.filter((message) => !drops(message));
  }

  /**
   * Moves the messages of a batch that `drops` selects to `dropped`, and the context of other senders among them to
   * `context`. Returns the batch that stays, or undefined when nothing of it stays. A decided injection is typed as it is,
   * so the sender's texts that stay go back as a batch of their own.
   */
  private dropFrom(
    batch: InboundBatch,
    senderId: string,
    drops: (message: InboundMessage) => boolean,
  ): InboundBatch | undefined {
    const dropping = batch.messages.filter(drops);
    if (dropping.length === 0) return batch;
    const others = batch.messages.filter((message) => message.senderId !== senderId);
    const stays = batch.messages.filter((message) => message.senderId === senderId && !drops(message));
    this.dropped.push(toBatch(batch.match, dropping, 0));
    if (others.length > 0) this.context.push(toBatch(batch.match, others, 0));
    return stays.length > 0 ? toBatch(batch.match, stays, batch.attempts) : undefined;
  }

  /**
   * Remembers a /stop that interrupts, for its sender and recipient: the highest queue row of such a /stop (a /stop without
   * a row keeps the row it had) and the acceptance order of the latest one.
   */
  private markStop(key: string, stop: InterruptingStop, row: number | undefined, order: number): void {
    let highestRow = row;
    const index = this.stops.findIndex((mark) => mark.key === key && sameRecipient(mark.recipient, stop.recipient));
    if (index !== -1) {
      const [previous] = this.stops.splice(index, 1);
      if (previous.row !== undefined && (highestRow === undefined || previous.row > highestRow)) highestRow = previous.row;
    }
    this.stops.push({ key, recipient: stop.recipient, row: highestRow, order });
    if (this.stops.length > STOP_MARK_LIMIT) this.stops.splice(0, this.stops.length - STOP_MARK_LIMIT);
  }

  /**
   * Whether a /stop of the sender, accepted after the message, drops it. A message with a queue row is dropped by a /stop
   * with a higher row; a message without one by a /stop accepted after it. Only a /stop for the message's recipient counts,
   * see targetsStop. A command is never dropped here: it stays, as in dropWaiting.
   */
  private stoppedBy(key: string, message: InboundMessage): boolean {
    if (message.text.startsWith("/")) return false;
    const order = this.acceptOrder.get(message);
    return this.stops.some(
      (mark) =>
        mark.key === key &&
        targetsStop(message.recipient, { recipient: mark.recipient }) &&
        (message.row !== undefined
          ? mark.row !== undefined && message.row < mark.row
          : order !== undefined && order < mark.order),
    );
  }

  /**
   * The batches that are due now: held messages once their wait has passed, commands at once, texts once their debounce
   * has passed. While a conversation has held messages, nothing else of it is released: the held ones go first.
   */
  flush(): InboundBatch[] {
    const now = this.options.now();
    const blocked = new Set<string>();
    const out: InboundBatch[] = [];
    for (const [key, held] of this.held) {
      blocked.add(key);
      if (held.dueAt > now) continue;
      this.held.delete(key);
      out.push(...held.batches);
    }
    for (const batch of this.immediate.splice(0)) {
      // Held texts of the sender go first, except that an urgent command is not held behind them.
      if (!batch.urgent && blocked.has(batchKey(batch.match, batch.messages[0].senderId))) {
        this.immediate.push(batch);
      } else {
        out.push({ ...toBatch(batch.match, batch.messages, 0), urgent: batch.urgent === true });
      }
    }
    for (const [key, batch] of this.pending) {
      if (blocked.has(key) || batch.dueAt > now) continue;
      this.pending.delete(key);
      out.push(toBatch(batch.match, batch.messages, 0));
    }
    return out;
  }

  private remember(key: string, now: number): boolean {
    const seenAt = this.seen.get(key);
    if (seenAt !== undefined && now - seenAt < DEDUP_TTL_MS) return false;
    this.seen.delete(key);
    this.seen.set(key, now);
    while (this.seen.size > DEDUP_LIMIT) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return true;
  }
}

/** Commands that act at once and do not wait for the sender's texts: /approve and /deny decide the session's approval. */
const URGENT_COMMAND = /^\/(approve|deny)(@\w+)?(\s|$)/i;
const STOP_COMMAND = /^\/stop(@\w+)?(\s|$)/i;
/**
 * Whether a text is a command that acts at once: /approve and /deny always, /stop only when it interrupts its session
 * (`stopInterrupts`). A /stop that does not interrupt is an ordinary command: with named chat tasks (`slashKeepsOrder`) it
 * waits for the texts before it.
 */
export function isUrgentCommand(text: string, stopInterrupts: boolean): boolean {
  const trimmed = text.trim();
  return URGENT_COMMAND.test(trimmed) || (stopInterrupts && STOP_COMMAND.test(trimmed));
}

/** Whether two recipients name the same place. Two messages with no recipient have the same one; a message with none does not match one that has it. */
function sameRecipient(a: RouteRecipient | undefined, b: RouteRecipient | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.kind === "pane") return b.kind === "pane" && a.paneId === b.paneId;
  return b.kind === "task" && a.name === b.name && a.paneId === b.paneId && a.server === b.server;
}

/**
 * The recipient a batch was first attempted for: a put-back injection keeps the one of its mention, any other batch the one
 * of its first message that has one. Undefined when nothing of it was attempted.
 */
export function rememberedRecipient(messages: readonly InboundMessage[], decided?: Injection): RouteRecipient | undefined {
  if (decided !== undefined) return messages[messages.length - 1].recipient;
  return messages.find((message) => message.recipient !== undefined)?.recipient;
}

/**
 * Whether a waiting text goes where a /stop is typed. A text never attempted goes to the recipient its sender has selected
 * at its delivery, the one the /stop goes to as well.
 */
function targetsStop(remembered: RouteRecipient | undefined, stop: InterruptingStop): boolean {
  return remembered === undefined || stop.recipient === undefined || sameRecipient(remembered, stop.recipient);
}

function dedupKey(message: InboundMessage): string {
  return `${message.platform}|${message.chat}|${message.thread ?? ""}|${message.messageId}`;
}

/** The key of one sender's messages in one route: their texts and commands keep their order within it. */
export function batchKey(match: RouteMatch, senderId: string): string {
  return `${match.key}|${senderId}`;
}

export function toBatch(match: RouteMatch, messages: InboundMessage[], attempts: number): InboundBatch {
  return { match, messages, text: messages.map((message) => message.text).join(" / "), attempts };
}

/**
 * The message a batch is addressed by: its sender, its task and the refusal of its sender. A put-back injection is addressed
 * by its last message, its mention; the messages before it are context and may come from any sender of the conversation.
 */
export function addressee(batch: InboundBatch): InboundMessage {
  return batch.messages[batch.decided === undefined ? 0 : batch.messages.length - 1];
}

const COMMAND_ACTIVATION = /^\/activation (mention|always)$/;

function isMention(message: InboundMessage, route: ReplyRoute): boolean {
  return message.replyToBot === true || message.mentionsBot === true || route.mentionPatterns.some((pattern) => new RegExp(pattern).test(message.text));
}

/**
 * The longest prefix of text whose encoded form fits maxChars. The encoded length grows with the prefix, so a binary
 * search needs about log2(text.length) calls of encode. A prefix never ends inside a surrogate pair.
 */
function fitToBudget(text: string, maxChars: number, encode: (text: string) => string): string {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (encode(text.slice(0, mid)).length <= maxChars) low = mid;
    else high = mid - 1;
  }
  const last = text.charCodeAt(low - 1);
  const cutsPair = low > 0 && last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, cutsPair ? low - 1 : low);
}

/**
 * The text injected for one mention: the messages since the last injection as context, then the mention. The oldest
 * context is dropped until the encoded text (prefix and escapes, as typed into the pane) fits maxChars, so the
 * injection step never cuts the mention. A mention longer than maxChars on its own is cut at the end.
 */
function withContext(
  history: readonly InboundMessage[],
  current: InboundMessage,
  maxChars: number,
  encode: (text: string) => string,
): string {
  const currentLine = `${current.sender}: ${current.text}`;
  for (let first = 0; ; first++) {
    const entries = history.slice(first).map((message) => `${message.sender}: ${message.text}`);
    const parts: string[] = [];
    if (entries.length > 0) parts.push(`[Chat messages since your last reply - for context] ${entries.join(" | ")}`);
    parts.push(`[Current message - respond to this] ${currentLine}`);
    const text = parts.join(" ");
    if (encode(text).length <= maxChars) return text;
    if (first >= history.length) return fitToBudget(text, maxChars, encode);
  }
}

/** The text of messages as one injection: their texts in order, joined by " / ". */
function joinTexts(messages: readonly InboundMessage[]): string {
  return messages.map((message) => message.text).join(" / ");
}

/**
 * An "always" batch as injections, in order. A message joins the open injection while the encoded text still fits
 * maxChars; otherwise it starts the next injection, so every injection carries only its own messages. Only a message that
 * fits no injection on its own is cut, as a mention is. A message the budget cuts to nothing is released.
 */
function packAlways(messages: readonly InboundMessage[], maxChars: number, encode: (text: string) => string): Consideration {
  const groups: InboundMessage[][] = [];
  for (const message of messages) {
    const open = groups[groups.length - 1];
    if (open !== undefined && encode(joinTexts([...open, message])).length <= maxChars) open.push(message);
    else groups.push([message]);
  }
  const injections: Injection[] = [];
  const released: InboundMessage[] = [];
  for (const group of groups) {
    // A group takes a message only while it fits, so only a single message can be longer than maxChars.
    const joined = joinTexts(group);
    const text = group.length === 1 ? fitToBudget(joined, maxChars, encode) : joined;
    if (text === "") released.push(...group);
    else injections.push({ text, messages: group, own: group });
  }
  return { injections, released };
}

/** A text typed into a pane, with the messages it carries: their queue rows settle once the text is typed in. */
export interface Injection {
  text: string;
  /** Every message the text carries, its context included. */
  messages: InboundMessage[];
  /**
   * The messages of the batch that was considered; the rest of `messages` is context from earlier messages. Set when the
   * text is decided, so a put-back injection keeps them.
   */
  own: InboundMessage[];
}

/** What the activation decided for one batch: the texts to type, and the messages that end without an injection. */
export interface Consideration {
  injections: Injection[];
  released: InboundMessage[];
}

/**
 * Decides, per conversation, what of a delivered batch is injected. An "always" conversation injects every batch, split
 * into injections that each fit maxInjectChars. A
 * "mention" conversation injects only the messages that mention the bot (or reply to its message) and keeps the rest
 * as context, which is cleared after each injection. The owner (first allowFrom id) changes the mode with
 * "/activation mention" or "/activation always"; the change lasts until the daemon restarts.
 */
export class ChatActivation {
  private readonly history = new Map<string, InboundMessage[]>();
  private readonly modes = new Map<string, ReplyRoute["activation"]>();

  /**
   * What to inject for one delivered batch. `encode` gives the form a text takes when it is typed into the pane, so the
   * length budget counts what the pane receives. Every message of the batch ends up in exactly one place: in an injection
   * (its row settles once the text is typed in), in `released` (it ends here without an injection), or in the context
   * kept for a later mention (its row waits for that injection).
   */
  consider(
    match: RouteMatch,
    messages: readonly InboundMessage[],
    encode: (text: string) => string = (text) => text,
  ): Consideration {
    const { route, key } = match;
    const [first] = messages;
    const command = messages.length === 1 ? COMMAND_ACTIVATION.exec(first.text) : null;
    if (command) {
      if (first.senderId === route.allowFrom[0]) this.modes.set(key, command[1] as ReplyRoute["activation"]);
      return { injections: [], released: [first] };
    }

    const mode = this.modes.get(key) ?? route.activation;
    if (mode === "always") return packAlways(messages, route.maxInjectChars, encode);

    const history = this.history.get(key) ?? [];
    const injections: Injection[] = [];
    const released: InboundMessage[] = [];
    for (const message of messages) {
      if (isMention(message, route)) {
        const text = withContext(history, message, route.maxInjectChars, encode);
        // Context the budget dropped inside the text is carried too: the injection consumed it.
        const carried = [...history, message];
        history.length = 0;
        if (text === "") released.push(...carried);
        else injections.push({ text, messages: carried, own: carried.filter((item) => messages.includes(item)) });
      } else {
        history.push(message);
        if (history.length > route.historyLimit) released.push(...history.splice(0, history.length - route.historyLimit));
      }
    }
    this.history.set(key, history);
    return { injections, released };
  }

  /**
   * Puts messages back as the context of a conversation, before the context it holds: a put-back injection that a /stop
   * dropped gives back the context of other senders. Returns the messages the history limit drops, so their rows end.
   */
  restore(match: RouteMatch, messages: readonly InboundMessage[]): InboundMessage[] {
    const history = [...messages, ...(this.history.get(match.key) ?? [])];
    const released = history.splice(0, Math.max(0, history.length - match.route.historyLimit));
    this.history.set(match.key, history);
    return released;
  }

  /**
   * Whether `consider` would inject this message if it arrived alone now. Reads the state and changes nothing: a command
   * never injects, an "always" conversation injects every text, a "mention" one only a mention.
   */
  injects(match: RouteMatch, message: InboundMessage): boolean {
    if (COMMAND_ACTIVATION.test(message.text)) return false;
    const mode = this.modes.get(match.key) ?? match.route.activation;
    return mode === "always" || isMention(message, match.route);
  }
}
