/**
 * What the listener does with one inbound message of a chat adapter, in order: the sender gate, the empty-text check,
 * deduplication, the reply to a registered notification, then the chat route. Pure apart from the sender file read,
 * which takes its path as an argument.
 */

import { existsSync, readFileSync } from "node:fs";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { resolveRoute, type InboundMessage, type RouteMatch } from "../inbound-router.js";
import type { ReplyRoute } from "../types.js";
import type { SessionMapping } from "../session-registry.js";
import { platformSwitchName } from "./registry.js";

/** A message is not repeated within this window (a platform may redeliver an update after a restart). */
const DEDUP_TTL_MS = 20 * 60 * 1000;
const DEDUP_LIMIT = 5000;

/** Remembers message keys for a while, so a redelivered message is injected once. */
export class MessageDeduper {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = DEDUP_TTL_MS,
    private readonly limit = DEDUP_LIMIT,
    private readonly now: () => number = Date.now,
  ) {}

  /** True the first time `key` is seen inside the window; false for a repeat. */
  firstSeen(key: string): boolean {
    const now = this.now();
    const seenAt = this.seen.get(key);
    if (seenAt !== undefined && now - seenAt < this.ttlMs) return false;
    this.seen.delete(key);
    this.seen.set(key, now);
    while (this.seen.size > this.limit) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return true;
  }
}

/** Sender ids allowed for a platform: the list in OMC_<ID>_ALLOWED_USERS and the pairing file. */
export function allowFilePath(platform: string): string {
  return getGlobalOmcStatePath("notify", `allow-${platform}.json`);
}

function readAllowFile(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    const senders = typeof parsed === "object" && parsed !== null ? (parsed as { senders?: unknown }).senders : undefined;
    return Array.isArray(senders) ? senders.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** IRC nicks are case-insensitive, so the sender compare ignores case on that platform only. */
function senderKey(platform: string, senderId: string): string {
  return platform === "irc" ? senderId.toLowerCase() : senderId;
}

/** Default deny: a sender is allowed only when named in the environment list or in the pairing file. */
export function senderAllowed(
  platform: string,
  senderId: string,
  env: NodeJS.ProcessEnv = process.env,
  pairingFile: string = allowFilePath(platform),
): boolean {
  const key = senderKey(platform, senderId);
  const same = (item: string): boolean => senderKey(platform, item) === key;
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
export function bindMessageToAdapter(message: InboundMessage, adapterId: string): InboundMessage {
  return { ...message, platform: adapterId };
}

export type AdapterDecision =
  | { action: "drop"; reason: "sender-not-allowed" | "empty-text" | "duplicate" }
  | { action: "reply"; mapping: SessionMapping }
  | { action: "route"; match: RouteMatch }
  | { action: "none" };

export interface AdapterInboundContext {
  routes: readonly ReplyRoute[];
  allowed(platform: string, senderId: string): boolean;
  /** True the first time a message id is seen. */
  firstSeen(platform: string, messageId: string): boolean;
  /** The notification a message replies to, from the session registry. */
  lookupReply(platform: string, messageId: string): SessionMapping | null;
  paneOfSession(sessionId: string): string | undefined;
}

/** Decide what to do with one inbound adapter message. The caller performs the action. */
export function decideAdapterMessage(message: InboundMessage, context: AdapterInboundContext): AdapterDecision {
  if (!context.allowed(message.platform, message.senderId)) return { action: "drop", reason: "sender-not-allowed" };
  if (message.text.trim() === "") return { action: "drop", reason: "empty-text" };
  if (!context.firstSeen(message.platform, message.messageId)) return { action: "drop", reason: "duplicate" };
  if (message.replyTo !== undefined) {
    const mapping = context.lookupReply(message.platform, message.replyTo);
    if (mapping) return { action: "reply", mapping };
  }
  const match = resolveRoute(message, context.routes, context.paneOfSession);
  if (match) return { action: "route", match };
  return { action: "none" };
}
