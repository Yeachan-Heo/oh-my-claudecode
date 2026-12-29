/**
 * What the listener does with one inbound message of a chat adapter, in order: the sender gate, the empty-text check,
 * deduplication, the reply to a registered notification, then the chat route. Pure apart from the sender file read,
 * which takes its path as an argument.
 */
import { existsSync, readFileSync } from "node:fs";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { resolveRoute } from "../inbound-router.js";
import { platformSwitchName } from "./registry.js";
/** A message is not repeated within this window (a platform may redeliver an update after a restart). */
const DEDUP_TTL_MS = 20 * 60 * 1000;
const DEDUP_LIMIT = 5000;
/** Remembers message keys for a while, so a redelivered message is injected once. */
export class MessageDeduper {
    ttlMs;
    limit;
    now;
    remembered = new Map();
    inFlight = new Set();
    constructor(ttlMs = DEDUP_TTL_MS, limit = DEDUP_LIMIT, now = Date.now) {
        this.ttlMs = ttlMs;
        this.limit = limit;
        this.now = now;
    }
    /** True when `key` was remembered inside the window. */
    has(key) {
        const rememberedAt = this.remembered.get(key);
        return rememberedAt !== undefined && this.now() - rememberedAt < this.ttlMs;
    }
    /** True when `key` is remembered or its action is in flight: a copy of the message is then a duplicate. */
    pending(key) {
        return this.inFlight.has(key) || this.has(key);
    }
    /** Mark `key` as in flight: its action is running, so a copy that arrives before it ends is a duplicate. */
    reserve(key) {
        this.inFlight.add(key);
    }
    /** End the action on `key`: remembered when the action did not fail, released otherwise. */
    settle(key, outcome) {
        this.inFlight.delete(key);
        if (outcome === "handled")
            this.remember(key);
    }
    /** Forget `key`, so a copy of the message is first seen again: a message whose injection failed is retried. */
    forget(key) {
        this.remembered.delete(key);
    }
    /** Remember `key` from now on; the oldest keys go first once the limit is reached. */
    remember(key) {
        this.remembered.delete(key);
        this.remembered.set(key, this.now());
        while (this.remembered.size > this.limit) {
            const oldest = this.remembered.keys().next().value;
            if (oldest === undefined)
                break;
            this.remembered.delete(oldest);
        }
    }
}
/** The key a message is remembered under: the platform and the message id. */
export function adapterMessageKey(platform, messageId) {
    return `${platform}:${messageId}`;
}
/** Sender ids allowed for a platform: the list in OMC_<ID>_ALLOWED_USERS and the pairing file. */
export function allowFilePath(platform) {
    return getGlobalOmcStatePath("notify", `allow-${platform}.json`);
}
export function readAllowFile(path) {
    if (!existsSync(path))
        return [];
    try {
        const parsed = JSON.parse(readFileSync(path, "utf-8"));
        const senders = typeof parsed === "object" && parsed !== null ? parsed.senders : undefined;
        return Array.isArray(senders) ? senders.filter((item) => typeof item === "string") : [];
    }
    catch {
        return [];
    }
}
/** IRC nicks are case-insensitive, so the sender compare ignores case on that platform only. */
function senderKey(platform, senderId) {
    return platform === "irc" ? senderId.toLowerCase() : senderId;
}
/** Default deny: a sender is allowed only when named in the environment list or in the pairing file. */
export function senderAllowed(platform, senderId, env = process.env, pairingFile = allowFilePath(platform)) {
    const key = senderKey(platform, senderId);
    const same = (item) => senderKey(platform, item) === key;
    const fromEnv = (env[`${platformSwitchName(platform)}_ALLOWED_USERS`] ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
    return fromEnv.some(same) || readAllowFile(pairingFile).some(same);
}
/**
 * The message as the adapter that received it reports it. The platform becomes the adapter's id, so the sender gate and
 * the reply lookup use that adapter's allow list and sessions, whatever platform the message names.
 */
export function bindMessageToAdapter(message, adapterId) {
    return { ...message, platform: adapterId };
}
/** Decide what to do with one inbound adapter message. The caller performs the action. */
export function decideAdapterMessage(message, context) {
    if (!context.allowed(message.platform, message.senderId))
        return { action: "drop", reason: "sender-not-allowed" };
    if (message.text.trim() === "")
        return { action: "drop", reason: "empty-text" };
    if (!context.firstSeen(message.platform, message.messageId))
        return { action: "drop", reason: "duplicate" };
    if (message.replyTo !== undefined) {
        const mapping = context.lookupReply(message.platform, message.replyTo);
        if (mapping)
            return { action: "reply", mapping };
    }
    const match = resolveRoute(message, context.routes, context.paneOfSession);
    if (match)
        return { action: "route", match };
    return { action: "none" };
}
/**
 * End the action on a message. It is remembered once its action did not fail. A failed action (injection refused, rate
 * limit, route not queued, or an exception) releases it, so a redelivery is tried again rather than dropped as a duplicate.
 */
export function recordAdapterMessage(deduper, message, outcome) {
    deduper.settle(adapterMessageKey(message.platform, message.messageId), outcome);
}
