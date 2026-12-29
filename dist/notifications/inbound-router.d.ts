/**
 * Chat routes for reply listening. A message in a routed chat that is not a reply to a notification goes to the
 * pane (or session) its route names. This module is pure: no network, no tmux, and no clock except the injected one.
 */
import type { ReplyRoute } from "./types.js";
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
}
/** A message matched to the route that covers it. */
export interface RouteMatch {
    route: ReplyRoute;
    /** Conversation key: the unit of activation, history and debounce; it names the route, so two routes of one chat never share one */
    key: string;
    /** Pane that receives the injection; null when the route's session has no pane yet */
    paneId: string | null;
}
export declare function idString(value: unknown, field: string): string;
export declare function idList(value: unknown, field: string): string[];
export declare function positiveInt(value: unknown, fallback: number, field: string): number;
/**
 * Validate the `notifications.reply.routes` array of .omc-config.json. Throws on the first invalid route, so a
 * misconfigured route never runs with a weaker check than the one written.
 */
export declare function parseReplyRoutes(raw: unknown): ReplyRoute[];
/** Key of the conversation a message belongs to, for the scope of its route. */
export declare function conversationKey(message: InboundMessage, scope: ReplyRoute["scope"]): string;
/**
 * The first route that covers the message: same platform and chat, same thread when the route names one, and the
 * sender is in its allowFrom. `paneOfSession` resolves a session target to the pane of its latest registry entry.
 * The covering route decides even when it has no pane (paneId null): a later route never takes the message.
 * Returns null when no route covers the message, which leaves the message to the reply path.
 */
export declare function resolveRoute(message: InboundMessage, routes: readonly ReplyRoute[], paneOfSession: (sessionId: string) => string | undefined): RouteMatch | null;
/** Debounce of one sender's texts in one conversation: OMC_REPLY_DEBOUNCE_MS, default 1500 ms. */
export declare function debounceMsFromEnv(): number;
/** Texts of one conversation that are delivered together, joined by " / " (a sanitized reply has no newline). */
export interface InboundBatch {
    match: RouteMatch;
    messages: InboundMessage[];
    text: string;
}
/**
 * Drops repeated messages and debounces the texts of one sender in one conversation. A text that starts with "/"
 * is a command: it is not debounced, and with `slashKeepsOrder` the texts of its sender that still wait go out first.
 * Time comes from the injected clock, so tests drive it.
 */
export declare class InboundBatcher {
    private readonly options;
    private readonly seen;
    private readonly pending;
    private readonly immediate;
    constructor(options: {
        debounceMs: number;
        now: () => number;
        /** Whether a command keeps its place after the sender's earlier texts (named chat tasks on). */
        slashKeepsOrder?: () => boolean;
    });
    /** Number of remembered message ids. */
    get dedupSize(): number;
    /** Adds a routed message. Returns false when the message id was seen within the dedup window. */
    push(message: InboundMessage, match: RouteMatch): boolean;
    /** Records the message id. Returns false when the id was seen within the dedup window; the message is then a repeat. */
    accept(message: InboundMessage): boolean;
    /** Forgets the message id, so a copy of the message is accepted again: a message whose injection failed is retried. */
    forget(message: InboundMessage): void;
    /** Queues a message that was accepted: a command at once, a text after its debounce. */
    enqueue(message: InboundMessage, match: RouteMatch): void;
    /** The batches that are due now: commands at once, texts once their debounce has passed. */
    flush(): InboundBatch[];
    private remember;
}
/** A text typed into a pane, with the messages it carries: their queue rows settle once the text is typed in. */
export interface Injection {
    text: string;
    messages: InboundMessage[];
}
/** What the activation decided for one batch: the texts to type, and the messages that end without an injection. */
export interface Consideration {
    injections: Injection[];
    released: InboundMessage[];
}
/**
 * Decides, per conversation, what of a delivered batch is injected. An "always" conversation injects every batch. A
 * "mention" conversation injects only the messages that mention the bot (or reply to its message) and keeps the rest
 * as context, which is cleared after each injection. The owner (first allowFrom id) changes the mode with
 * "/activation mention" or "/activation always"; the change lasts until the daemon restarts.
 */
export declare class ChatActivation {
    private readonly history;
    private readonly modes;
    /**
     * What to inject for one delivered batch. `encode` gives the form a text takes when it is typed into the pane, so the
     * length budget counts what the pane receives. Every message of the batch ends up in exactly one place: in an injection
     * (its row settles once the text is typed in), in `released` (it ends here without an injection), or in the context
     * kept for a later mention (its row waits for that injection).
     */
    consider(match: RouteMatch, messages: readonly InboundMessage[], encode?: (text: string) => string): Consideration;
    /**
     * Whether `consider` would inject this message if it arrived alone now. Reads the state and changes nothing: a command
     * never injects, an "always" conversation injects every text, a "mention" one only a mention.
     */
    injects(match: RouteMatch, message: InboundMessage): boolean;
}
