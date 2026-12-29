/**
 * Chat routes for reply listening. A message in a routed chat that is not a reply to a notification goes to the
 * pane (or session) its route names. This module is pure: no network, no tmux, and no clock except the injected one.
 */
import { platformAdapter } from "./platforms/registry.js";
const ROUTE_PLATFORMS = ["telegram", "discord-bot", "slack-bot", "feishu"];
const DEFAULT_HISTORY_LIMIT = 50;
/** Lark groups keep fewer waiting messages: the injected context is short by design. */
const DEFAULT_FEISHU_HISTORY_LIMIT = 8;
const DEFAULT_MAX_INJECT_CHARS = 4000;
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function idString(value, field) {
    if (typeof value === "string" && value.trim() !== "")
        return value;
    if (typeof value === "number" && Number.isSafeInteger(value))
        return String(value);
    throw new Error(`${field} must be a non-empty id`);
}
export function idList(value, field) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        throw new Error(`${field} must be an array`);
    return value.map((item, index) => idString(item, `${field}[${index}]`));
}
export function positiveInt(value, fallback, field) {
    if (value === undefined)
        return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new Error(`${field} must be a positive integer`);
    }
    return value;
}
function parseRoute(entry, index) {
    const field = `notifications.reply.routes[${index}]`;
    if (!isRecord(entry))
        throw new Error(`${field} must be an object`);
    const platform = entry.platform;
    if (typeof platform !== "string" || (!ROUTE_PLATFORMS.includes(platform) && platformAdapter(platform) === undefined)) {
        throw new Error(`${field}.platform must be one of ${ROUTE_PLATFORMS.join(", ")} or a registered chat adapter`);
    }
    if (!isRecord(entry.target))
        throw new Error(`${field}.target must be an object`);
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
    if (allowFrom.length === 0)
        throw new Error(`${platform} route needs allowFrom (${field})`);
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
        }
        catch {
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
        mentionPatterns: mentionPatterns,
        historyLimit: positiveInt(entry.historyLimit, defaultHistoryLimit, `${field}.historyLimit`),
        maxInjectChars: positiveInt(entry.maxInjectChars, DEFAULT_MAX_INJECT_CHARS, `${field}.maxInjectChars`),
        visibleReplies: "auto",
    };
}
/**
 * Validate the `notifications.reply.routes` array of .omc-config.json. Throws on the first invalid route, so a
 * misconfigured route never runs with a weaker check than the one written.
 */
export function parseReplyRoutes(raw) {
    if (raw === undefined || raw === null)
        return [];
    if (!Array.isArray(raw))
        throw new Error("notifications.reply.routes must be an array");
    const routes = raw.map((entry, index) => parseRoute(entry, index));
    const bindings = new Set();
    for (const route of routes) {
        if (route.platform !== "feishu")
            continue;
        const binding = `${route.appId}|${route.chat}`;
        if (bindings.has(binding)) {
            throw new Error("notifications.reply.routes: two routes for one Lark app and chat; keep one");
        }
        bindings.add(binding);
    }
    return routes;
}
/** Key of the conversation a message belongs to, for the scope of its route. */
export function conversationKey(message, scope) {
    let key = `${message.platform}:${message.chat}`;
    if (scope !== "chat" && message.thread !== undefined)
        key += `:thread:${message.thread}`;
    if (scope === "sender")
        key += `:sender:${message.senderId}`;
    return key;
}
/**
 * Name of a route in the conversation keys: its position in the configured list and what it covers. Two routes of one
 * chat then keep apart their history, debounce and activation mode, and an edited route does not inherit another's state.
 */
function routeName(index, route) {
    const target = route.target.pane !== undefined ? `pane=${route.target.pane}` : `session=${route.target.session}`;
    return `route:${index}:${route.platform}:${route.chat}:thread=${route.thread ?? ""}:${target}`;
}
/**
 * The first route that covers the message: same platform and chat, same thread when the route names one, and the
 * sender is in its allowFrom. `paneOfSession` resolves a session target to the pane of its latest registry entry.
 * The covering route decides even when it has no pane (paneId null): a later route never takes the message.
 * Returns null when no route covers the message, which leaves the message to the reply path.
 */
export function resolveRoute(message, routes, paneOfSession) {
    for (const [index, route] of routes.entries()) {
        if (route.platform !== message.platform || route.chat !== message.chat)
            continue;
        if (route.appId !== undefined && route.appId !== message.appId)
            continue;
        if (route.thread !== undefined && route.thread !== message.thread)
            continue;
        if (!route.allowFrom.includes(message.senderId))
            continue;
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
export function debounceMsFromEnv() {
    const raw = process.env.OMC_REPLY_DEBOUNCE_MS;
    if (raw === undefined || !/^\d+$/.test(raw))
        return DEFAULT_DEBOUNCE_MS;
    return Number(raw);
}
/**
 * Drops repeated messages and debounces the texts of one sender in one conversation. A text that starts with "/"
 * is a command: it is not debounced, and with `slashKeepsOrder` the texts of its sender that still wait go out first.
 * Time comes from the injected clock, so tests drive it.
 */
export class InboundBatcher {
    options;
    seen = new Map();
    pending = new Map();
    immediate = [];
    constructor(options) {
        this.options = options;
    }
    /** Number of remembered message ids. */
    get dedupSize() {
        return this.seen.size;
    }
    /** Adds a routed message. Returns false when the message id was seen within the dedup window. */
    push(message, match) {
        if (!this.accept(message))
            return false;
        this.enqueue(message, match);
        return true;
    }
    /** Records the message id. Returns false when the id was seen within the dedup window; the message is then a repeat. */
    accept(message) {
        return this.remember(dedupKey(message), this.options.now());
    }
    /** Forgets the message id, so a copy of the message is accepted again: a message whose injection failed is retried. */
    forget(message) {
        this.seen.delete(dedupKey(message));
    }
    /** Queues a message that was accepted: a command at once, a text after its debounce. */
    enqueue(message, match) {
        const now = this.options.now();
        const key = `${match.key}|${message.senderId}`;
        if (message.text.startsWith("/")) {
            // A command runs after the texts this sender sent before it. Those texts are due now, so they reach the task
            // that was selected when they were sent.
            const waiting = this.options.slashKeepsOrder?.() ? this.pending.get(key) : undefined;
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
        }
        else {
            this.pending.set(key, { match, messages: [message], dueAt: now + this.options.debounceMs });
        }
    }
    /** The batches that are due now: commands at once, texts once their debounce has passed. */
    flush() {
        const now = this.options.now();
        const due = this.immediate.splice(0);
        for (const [key, batch] of this.pending) {
            if (batch.dueAt <= now) {
                due.push(batch);
                this.pending.delete(key);
            }
        }
        return due.map(({ match, messages }) => ({
            match,
            messages,
            text: messages.map((message) => message.text).join(" / "),
        }));
    }
    remember(key, now) {
        const seenAt = this.seen.get(key);
        if (seenAt !== undefined && now - seenAt < DEDUP_TTL_MS)
            return false;
        this.seen.delete(key);
        this.seen.set(key, now);
        while (this.seen.size > DEDUP_LIMIT) {
            const oldest = this.seen.keys().next().value;
            if (oldest === undefined)
                break;
            this.seen.delete(oldest);
        }
        return true;
    }
}
function dedupKey(message) {
    return `${message.platform}|${message.chat}|${message.thread ?? ""}|${message.messageId}`;
}
const COMMAND_ACTIVATION = /^\/activation (mention|always)$/;
function isMention(message, route) {
    return message.replyToBot === true || message.mentionsBot === true || route.mentionPatterns.some((pattern) => new RegExp(pattern).test(message.text));
}
/**
 * The longest prefix of text whose encoded form fits maxChars. The encoded length grows with the prefix, so a binary
 * search needs about log2(text.length) calls of encode. A prefix never ends inside a surrogate pair.
 */
function fitToBudget(text, maxChars, encode) {
    let low = 0;
    let high = text.length;
    while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (encode(text.slice(0, mid)).length <= maxChars)
            low = mid;
        else
            high = mid - 1;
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
function withContext(history, current, maxChars, encode) {
    const currentLine = `${current.sender}: ${current.text}`;
    for (let first = 0;; first++) {
        const entries = history.slice(first).map((message) => `${message.sender}: ${message.text}`);
        const parts = [];
        if (entries.length > 0)
            parts.push(`[Chat messages since your last reply - for context] ${entries.join(" | ")}`);
        parts.push(`[Current message - respond to this] ${currentLine}`);
        const text = parts.join(" ");
        if (encode(text).length <= maxChars)
            return text;
        if (first >= history.length)
            return fitToBudget(text, maxChars, encode);
    }
}
/**
 * Decides, per conversation, what of a delivered batch is injected. An "always" conversation injects every batch. A
 * "mention" conversation injects only the messages that mention the bot (or reply to its message) and keeps the rest
 * as context, which is cleared after each injection. The owner (first allowFrom id) changes the mode with
 * "/activation mention" or "/activation always"; the change lasts until the daemon restarts.
 */
export class ChatActivation {
    history = new Map();
    modes = new Map();
    /**
     * What to inject for one delivered batch. `encode` gives the form a text takes when it is typed into the pane, so the
     * length budget counts what the pane receives. Every message of the batch ends up in exactly one place: in an injection
     * (its row settles once the text is typed in), in `released` (it ends here without an injection), or in the context
     * kept for a later mention (its row waits for that injection).
     */
    consider(match, messages, encode = (text) => text) {
        const { route, key } = match;
        const [first] = messages;
        const command = messages.length === 1 ? COMMAND_ACTIVATION.exec(first.text) : null;
        if (command) {
            if (first.senderId === route.allowFrom[0])
                this.modes.set(key, command[1]);
            return { injections: [], released: [first] };
        }
        const mode = this.modes.get(key) ?? route.activation;
        if (mode === "always") {
            const text = fitToBudget(messages.map((message) => message.text).join(" / "), route.maxInjectChars, encode);
            if (text === "")
                return { injections: [], released: [...messages] };
            return { injections: [{ text, messages: [...messages] }], released: [] };
        }
        const history = this.history.get(key) ?? [];
        const injections = [];
        const released = [];
        for (const message of messages) {
            if (isMention(message, route)) {
                const text = withContext(history, message, route.maxInjectChars, encode);
                // Context the budget dropped inside the text is carried too: the injection consumed it.
                const carried = [...history, message];
                history.length = 0;
                if (text === "")
                    released.push(...carried);
                else
                    injections.push({ text, messages: carried });
            }
            else {
                history.push(message);
                if (history.length > route.historyLimit)
                    released.push(...history.splice(0, history.length - route.historyLimit));
            }
        }
        this.history.set(key, history);
        return { injections, released };
    }
    /**
     * Whether `consider` would inject this message if it arrived alone now. Reads the state and changes nothing: a command
     * never injects, an "always" conversation injects every text, a "mention" one only a mention.
     */
    injects(match, message) {
        if (COMMAND_ACTIVATION.test(message.text))
            return false;
        const mode = this.modes.get(match.key) ?? match.route.activation;
        return mode === "always" || isMention(message, match.route);
    }
}
