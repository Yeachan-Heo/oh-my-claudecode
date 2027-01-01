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
}

interface PendingBatch {
  match: RouteMatch;
  messages: InboundMessage[];
  dueAt: number;
}

/** Batches put back after a failed delivery; they are released in order once `dueAt` has passed. */
interface HeldBatch {
  dueAt: number;
  batches: InboundBatch[];
}

/**
 * Drops repeated messages and debounces the texts of one sender in one conversation. A text that starts with "/"
 * is a command: it is not debounced, and with `slashKeepsOrder` the texts of its sender that still wait go out first.
 * Time comes from the injected clock, so tests drive it.
 */
export class InboundBatcher {
  private readonly seen = new Map<string, number>();
  private readonly pending = new Map<string, PendingBatch>();
  private readonly immediate: PendingBatch[] = [];
  private readonly held = new Map<string, HeldBatch>();
  private readonly dropped: InboundBatch[] = [];

  constructor(
    private readonly options: {
      debounceMs: number;
      now: () => number;
      /** Whether a command keeps its place after the sender's earlier texts (named chat tasks on). */
      slashKeepsOrder?: () => boolean;
    },
  ) {}

  /** Number of remembered message ids. */
  get dedupSize(): number {
    return this.seen.size;
  }

  /**
   * Routed messages not delivered yet: waiting for their debounce, due now, or put back after a failed delivery. A
   * listener holding any of them is not idle, so a handoff does not drop them.
   */
  get waiting(): number {
    return this.pending.size + this.immediate.length + this.held.size;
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
   * message is still a repeat.
   */
  requeue(batch: InboundBatch, dueAt: number): void {
    const key = batchKey(batch.match, addressee(batch).senderId);
    const held = this.held.get(key);
    if (held === undefined) {
      this.held.set(key, { dueAt, batches: [batch] });
      return;
    }
    held.batches.push(batch);
    held.dueAt = Math.max(held.dueAt, dueAt);
  }

  /**
   * Takes the batches that /stop dropped since the last call. Their messages end without an injection, and the sender
   * of each is told that its text was not delivered.
   */
  takeDropped(): InboundBatch[] {
    return this.dropped.splice(0);
  }

  /** Queues a message that was accepted: a command at once, a text after its debounce. */
  enqueue(message: InboundMessage, match: RouteMatch): void {
    const now = this.options.now();
    const key = batchKey(match, message.senderId);
    if (message.text.startsWith("/")) {
      // /stop drops the texts of its sender that still wait for their debounce: they were sent before the stop and must not
      // be typed after it.
      if (STOP_COMMAND.test(message.text.trim())) {
        const waitingTexts = this.pending.get(key);
        if (waitingTexts) {
          this.pending.delete(key);
          this.dropped.push(toBatch(waitingTexts.match, waitingTexts.messages, 0));
        }
      }
      // A command runs after the texts this sender sent before it. Those texts are due now, so they reach the task
      // that was selected when they were sent.
      // An urgent command does not wait for the texts before it (see isUrgentCommand).
      const waiting = this.options.slashKeepsOrder?.() && !isUrgentCommand(message.text) ? this.pending.get(key) : undefined;
      if (waiting) {
        this.pending.delete(key);
        this.immediate.push(waiting);
      }
      this.immediate.push({ match, messages: [message], dueAt: now });
      return;
    }

    const batch = this.pending.get(key);
    if (batch) {
      batch.match = match;
      batch.messages.push(message);
      batch.dueAt = now + this.options.debounceMs;
    } else {
      this.pending.set(key, { match, messages: [message], dueAt: now + this.options.debounceMs });
    }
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
      if (!isUrgentCommand(batch.messages[0].text) && blocked.has(batchKey(batch.match, batch.messages[0].senderId))) {
        this.immediate.push(batch);
      } else {
        out.push(toBatch(batch.match, batch.messages, 0));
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

/** Commands that act at once and do not wait for the sender's texts: /stop interrupts the session, /approve and /deny decide its approval. */
const URGENT_COMMAND = /^\/(stop|approve|deny)(@\w+)?(\s|$)/i;
/** The stop command: it also drops the sender's texts that still wait for their debounce. */
const STOP_COMMAND = /^\/stop(@\w+)?(\s|$)/i;

/** Whether a text is one of the commands that act at once (see URGENT_COMMAND). */
export function isUrgentCommand(text: string): boolean {
  return URGENT_COMMAND.test(text.trim());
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
   * Whether `consider` would inject this message if it arrived alone now. Reads the state and changes nothing: a command
   * never injects, an "always" conversation injects every text, a "mention" one only a mention.
   */
  injects(match: RouteMatch, message: InboundMessage): boolean {
    if (COMMAND_ACTIVATION.test(message.text)) return false;
    const mode = this.modes.get(match.key) ?? match.route.activation;
    return mode === "always" || isMention(message, match.route);
  }
}
